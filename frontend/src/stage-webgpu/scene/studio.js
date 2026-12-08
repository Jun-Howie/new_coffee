import { Fn, directionToFaceDirection, float, ivec2, interleavedGradientNoise, mrt, normalViewGeometry, output, pass, positionWorld, screenCoordinate, texture, textureLoad, uniform, uv, vec2, vec3, vec4, vogelDiskSample, wgslFn } from 'three/tsl';
import bakedWorktopUrl from '../assets/tabletop/cafe-worktop-clean.jpg?url';
import { loadCafeBackdrop } from './cafe-backdrop.js';
import { CARAFE_Y0, KETTLE_REST_X, KETTLE_REST_Z, TABLE_Y } from './brew-layout.js';
import { createDetailInset } from './detail-inset.js';
import { ao } from './studio-gtao.js';
import { createUtensilHighlight } from './carafe-highlight.js';

const cardRadiance = wgslFn(`
fn studioCard(p: vec2f, radiance: vec3f) -> vec3f {
    let edge = min(p, vec2f(1.0) - p);
    return radiance * smoothstep(0.0,0.14,edge.x) * smoothstep(0.0,0.10,edge.y);
}`);

// The baked counter has fixed lighting; add the moving pot's contact shadow
// in its plane so the base visibly settles even when the film is scrubbed.
const kettleShadow = wgslFn(`fn kettleShadow(p:vec2f, base:vec3f, tableY:f32)->f32 {
    let h = max(0.0, base.y - tableY);
    let d = length((p - base.xz - vec2f(0.04,0.025)*h) * vec2f(1.0,0.94));
    let edge = 0.08 + 0.20*h;
    let shadow = 1.0-smoothstep(0.29,0.385+edge,d);
    return 1.0-0.43*exp(-4.3*h)*shadow;
}`);

// Narrow contact at the paper foot, with softer occlusion behind the cup.
// Both terms attenuate the existing baked light on the worktop.
const paperCupShadow = wgslFn(`fn paperCupShadow(p:vec2f, base:vec3f, tableY:f32)->f32 {
    let height = max(0.0, base.y - tableY);
    let delta = p - base.xz;
    let seat = 1.0 - smoothstep(0.205, 0.260 + 0.12*height, length(delta));
    let offset = vec2f(0.044, -0.022) * (1.0 + height);
    let soft = 1.0 - smoothstep(0.17, 0.42 + 0.30*height, length((delta - offset)*vec2f(0.95,1.1)));
    return (1.0 - 0.41*seat*exp(-23.0*height)) * (1.0 - 0.19*soft*exp(-6.0*height));
}`);

async function loadBakedWorktop(THREE, signal, carafeContact) {
    const response = await fetch(bakedWorktopUrl, { signal });
    if (!response.ok) throw new Error(`桌面贴图加载失败（HTTP ${response.status}）`);
    const image = await createImageBitmap(await response.blob(), { colorSpaceConversion: 'none' });
    if (signal?.aborted) {
        image.close();
        signal.throwIfAborted();
    }
    const map = new THREE.Texture(image);
    map.flipY = false;
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 8;
    map.needsUpdate = true;

    // tabletop.py packs the centre 16 scene units into 80% of the bake.
    // ImageBitmap row zero is the back edge (world Z = -0.55).
    const x = positionWorld.x;
    const center = x.clamp(-8, 8);
    const u = center.mul(0.05).add(x.sub(center).mul(0.003125)).add(0.5);
    const v = positionWorld.z.add(0.55).div(7.22);
    const material = new THREE.MeshBasicNodeMaterial();
    material.name = 'Plaster Grey 04 · baked window light';
    const kettleBase = uniform(new THREE.Vector3(0, 10, 0));
    const cupBase = uniform(new THREE.Vector3(0, 10, 0));
    material.colorNode = texture(map, vec2(u, v)).rgb
        .mul(kettleShadow(positionWorld.xz, kettleBase, float(TABLE_Y)))
        .mul(paperCupShadow(positionWorld.xz, cupBase, float(TABLE_Y)))
        .mul(carafeContact.matOnWorktop())
        .mul(carafeContact.visibility(TABLE_Y));
    return { material, kettleBase, cupBase, dispose() { map.dispose(); image.close(); } };
}

function smooth(lo, hi, value) {
    const t = Math.min(1, Math.max(0, (value - lo) / (hi - lo)));
    return t * t * (3 - 2 * t);
}

// The photograph covers the rear wall. Neutral softboxes fill the remaining
// directions in the reflection probe, including the space behind the viewer.
function makeRoomRadiance(THREE, image) {
    const thumbnail = document.createElement('canvas');
    thumbnail.width = 320;
    thumbnail.height = Math.round(320 * image.height / image.width);
    const ctx = thumbnail.getContext('2d');
    ctx.drawImage(image, 0, 0, thumbnail.width, thumbnail.height);
    const imageData = ctx.getImageData(0, 0, thumbnail.width, thumbnail.height).data;
    const linear = Array.from({length:256}, (_,i) => THREE.ColorManagement.colorSpaceToWorking(
        new THREE.Color(i/255, 0, 0), THREE.SRGBColorSpace).r);
    const cardSpecs = [
        [[-.72,.51,.48], [.65,.86], .48, [1.34,1.29,1.23]],
        [[.32,.92,.14], [.70,.37], .45, [.95,.93,.91]],
        [[.91,.14,.35], [.16,.70], .52, [.91,.94,.99]],
    ];
    const cards = cardSpecs.map(([n,size,softness,color]) => {
        const normal = new THREE.Vector3(...n).normalize();
        const side = new THREE.Vector3(0,1,0).cross(normal).normalize();
        const up = normal.clone().cross(side);
        return { normal, side, up, size, softness, color };
    });
    const width = 512, height = 256;
    const pixels = new Uint16Array(width * height * 4);
    const direction = new THREE.Vector3();
    const rgb = [0,0,0];
    for (let y = 0; y < height; y++) {
        const latitude = ((y + 0.5) / height - 0.5) * Math.PI;
        const altitude = Math.sin(latitude), plane = Math.cos(latitude);
        const upper = smooth(-0.45, 0.2, altitude), ceiling = smooth(0.13, 0.94, altitude);
        for (let x = 0; x < width; x++) {
            const a = ((x + 0.5) / width - 0.5) * 2 * Math.PI;
            direction.set(Math.cos(a) * plane, altitude, Math.sin(a) * plane);
            rgb[0] = .20 + .11*upper + .14*ceiling;
            rgb[1] = .19 + .12*upper + .14*ceiling;
            rgb[2] = .18 + .13*upper + .15*ceiling;
            if (direction.z < -.05) {
                const u = .50 + direction.x / (-direction.z*2.50);
                const v = .53 - direction.y / (-direction.z*1.42);
                const w = smooth(0,.07,Math.min(u,v,1-u,1-v));
                if (w > 0) {
                    const i = 4*(Math.floor(v*thumbnail.height)*thumbnail.width + Math.floor(u*thumbnail.width));
                    for (let k=0; k<3; k++) rgb[k] += w*(linear[imageData[i+k]]*.78 - rgb[k]);
                }
            }
            for (const c of cards) {
                const facing = direction.dot(c.normal);
                if (facing <= 0) continue;
                const u = Math.abs(direction.dot(c.side)) / facing;
                const v = Math.abs(direction.dot(c.up)) / facing;
                const w = (1 - smooth(c.size[0] * (1 - c.softness), c.size[0] * (1 + c.softness), u))
                        * (1 - smooth(c.size[1] * (1 - c.softness), c.size[1] * (1 + c.softness), v));
                for (let i = 0; i < 3; i++) rgb[i] += w * c.color[i];
            }
            const at = (y * width + x) * 4;
            for (let i = 0; i < 3; i++) pixels[at + i] = THREE.DataUtils.toHalfFloat(rgb[i]);
            pixels[at + 3] = 0x3c00;
        }
    }
    const texture = new THREE.DataTexture(pixels, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
    texture.mapping = THREE.EquirectangularReflectionMapping;
    texture.colorSpace = THREE.LinearSRGBColorSpace;
    texture.minFilter = texture.magFilter = THREE.LinearFilter;
    texture.needsUpdate = true;
    return texture;
}

function addLights(THREE, scene, shadows) {
    const ambient = new THREE.AmbientLight(0xf3f3f5, 0.38);
    // A 5000 K D50 key in the D65 sRGB working space, balanced by the neutral room.
    const key = new THREE.DirectionalLight(0xffebce, 1.72);
    key.position.set(-3.2, 5.7 - .118, 3.3);
    key.target.position.set(.25, .7 - .118, 0);
    key.castShadow = shadows;
    key.shadow.mapSize.set(4096, 4096);
    Object.assign(key.shadow.camera, { left:-3.4, right:3.4, top:3.8, bottom:-3.0, near:.5, far:16 });
    key.shadow.camera.updateProjectionMatrix();
    key.shadow.bias = -.00016;
    key.shadow.normalBias = .004;
    if (shadows) key.shadow.filterNode = windowShadow;
    const edge = new THREE.PointLight(0xfff7f0, 2.2, 7, 2);
    edge.position.set(1.4, 3.6 - .118, -2.1);
    const fill = new THREE.PointLight(0xe8efff, 2.25, 6, 2);
    fill.position.set(-1.5, 2.25 - .118, 2.5);
    scene.add(ambient, key, key.target, edge, fill);
}

// The window subtends four degrees. Use blocker/receiver separation in the
// orthographic shadow map so a raised kettle casts a softer shadow than the mat.
const windowShadow = Fn(({depthTexture, shadowCoord}) => {
    const turn = interleavedGradientNoise(screenCoordinate.xy).mul(2 * Math.PI);
    const total = float(0).toVar();
    const count = float(0).toVar();
    for (let i = 0; i < 8; i++) {
        const q = shadowCoord.xy.add(vogelDiskSample(i, 8, turn).mul(.025));
        const coord = ivec2(q.clamp(0, 1).mul(4095));
        const blocker = textureLoad(depthTexture, coord, 0).r;
        const gap = shadowCoord.z.sub(blocker);
        const weight = gap.greaterThan(.0015).select(1, 0);
        total.addAssign(gap.mul(weight));
        count.addAssign(weight);
    }
    const radius = total.div(count.max(1)).mul(.1594).clamp(.00037,.035).toVar();
    const visibility = float(0).toVar();
    for (let i = 0; i < 16; i++) {
        const q = shadowCoord.xy.add(vogelDiskSample(i, 16, turn).mul(radius));
        visibility.addAssign(texture(depthTexture, q).compare(shadowCoord.z));
    }
    return visibility.div(16);
});

export function placeWorktop(studio) {
    const worktop = studio.getObjectByName('Walnut worktop');
    // Seat the tabletop under the mat. Its back edge faces the bear.
    studio.position.y = TABLE_Y;
    worktop.scale.x = 4;
    worktop.position.z = 3.06;
    return worktop;
}

export async function setupStudio(THREE, renderer, scene, studio, { signal, carafeContact }) {
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.93;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;

    const loaded = await Promise.allSettled([
        loadCafeBackdrop(THREE, renderer.toneMappingExposure, signal),
        loadBakedWorktop(THREE, signal, carafeContact),
    ]);
    const failed = loaded.find(result => result.status === 'rejected');
    if (failed) {
        for (const result of loaded) if (result.status === 'fulfilled') result.value.dispose();
        throw failed.reason;
    }
    const [backdrop, tabletop] = loaded.map(result => result.value);

    const worktop = placeWorktop(studio);
    worktop.material = tabletop.material;
    worktop.receiveShadow = false;
    studio.traverse(object => {
        if (object.isMesh) object.visible = object === worktop;
    });
    const hdr = makeRoomRadiance(THREE, backdrop.image);
    const generator = new THREE.PMREMGenerator(renderer);
    let sky, local;
    function dispose() {
        scene.backgroundNode = null;
        scene.background = null;
        backdrop.dispose();
        tabletop.dispose();
        scene.environment = null;
        local?.brewer.dispose();
        local?.kettle.dispose();
        sky?.dispose();
        hdr.dispose();
    }
    try {
        sky = generator.fromEquirectangular(hdr);
        scene.backgroundNode = backdrop.background;
        scene.environment = sky.texture;
        addLights(THREE, scene, true);
        local = captureCountertopEnvironments(THREE, generator, scene, studio, hdr, sky);
    } catch (error) {
        dispose();
        throw error;
    } finally {
        generator.dispose();
    }
    return {
        dispose,
        setView: backdrop.setView,
        setViewport: backdrop.setViewport,
        kettleBase: tabletop.kettleBase.value,
        cupBase: tabletop.cupBase.value,
        applyGearEnvironment(brewer, kettle) {
            applyReflection(brewer, local.brewer.texture);
            applyReflection(kettle, local.kettle.texture);
        }
    };
}

function applyReflection(root, texture) {
    root.traverse(object => {
        if (!object.isMesh) return;
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) {
            if (material && 'envMap' in material) {
                material.envMap = texture;
                material.needsUpdate = true;
            }
        }
    });
}

function captureCountertopEnvironments(THREE, generator, scene, studio, hdr, sky) {
    const probe = new THREE.Scene();
    probe.background = hdr;
    probe.environment = sky.texture;
    const studioCopy = studio.clone(true);
    studioCopy.traverse(object => {
        if (object.userData.godotLayers === 4) object.visible = false;
    });
    probe.add(studioCopy);
    const mat = scene.getObjectByName('Lizi brew mat');
    if (mat) {
        const copy = mat.clone(true);
        mat.updateWorldMatrix(true, false);
        copy.matrixAutoUpdate = false;
        copy.matrix.copy(mat.matrixWorld);
        probe.add(copy);
    }
    addLights(THREE, probe, false);
    const cards = [];
    let brewer;
    try {
        const center = new THREE.Vector3(0, CARAFE_Y0 + .58 - .118, 0);
        for (const [pos,size,power] of [
            [[-1.85,1.08,1.35],[.31,2.4],[4.1,4.0,3.8]],
            [[-1.45,1.10,1.70],[.12,2.2],[3.1,3.0,2.9]],
            [[1.77,1.03,-1.0],[.39,1.7],[2.9,3.2,3.5]]
        ]) {
            const mat = new THREE.MeshBasicNodeMaterial({ side:THREE.DoubleSide, toneMapped:false });
            mat.colorNode = cardRadiance(uv(), vec3(...power).mul(.37));
            const card = new THREE.Mesh(new THREE.PlaneGeometry(...size), mat);
            card.position.set(pos[0], CARAFE_Y0 + pos[1]-.118, pos[2]);
            card.lookAt(center);
            probe.add(card);
            cards.push(card);
        }
        brewer = generator.fromScene(probe, 0, .02, 35, { size:256, position:center });
        // The steel sees bare counter immediately below it, with the ceramic
        // mat off to its side. Satin reflections need only a low-resolution probe.
        const kettleCenter = new THREE.Vector3(KETTLE_REST_X, TABLE_Y + .45, KETTLE_REST_Z);
        // Negative fill breaks up the broad front window across the curved steel.
        const flagMaterial = new THREE.MeshBasicNodeMaterial({
            color: new THREE.Color(.071, .068, .064), side: THREE.DoubleSide, toneMapped: false
        });
        const flag = new THREE.Mesh(new THREE.PlaneGeometry(.93, 2.05), flagMaterial);
        flag.position.set(-.72, .37, 1.05).add(kettleCenter);
        flag.lookAt(kettleCenter);
        probe.add(flag);
        cards.push(flag);
        const kettle = generator.fromScene(probe, 0, .02, 35, { size:128, position:kettleCenter });
        return {brewer, kettle};
    } catch (error) {
        brewer?.dispose();
        throw error;
    } finally {
        for (const card of cards) {
            card.geometry.dispose();
            card.material.dispose();
        }
    }
}

export function createStudioPipeline(THREE, renderer, scene, camera, bedCenter, { insetAnchor = 'top-right' } = {}) {
    const pipeline = new THREE.RenderPipeline(renderer);
    const scenePass = pass(scene, camera);
    // Match the depth owner: a film drawn over the glass without writing depth
    // must also leave the underlying surface normal intact.
    const surfaceNormal = Fn(builder => {
        if (!builder.material.depthWrite) return vec4(0);
        const normal = builder.isFlatShading() ? normalViewGeometry : directionToFaceDirection(normalViewGeometry);
        return vec4(normal, 1);
    })();
    scenePass.setMRT(mrt({ output, normal: surfaceNormal }).setBlendMode('normal', new THREE.BlendMode(THREE.NormalBlending)));
    const color = scenePass.getTextureNode('output');
    const depth = scenePass.getTextureNode('depth');
    const normal = scenePass.getTextureNode('normal');
    normal.value.minFilter = normal.value.magFilter = THREE.NearestFilter;
    const occlusion = ao(depth, normal, camera);
    occlusion.resolutionScale = .5;
    occlusion.radius.value = .38;
    occlusion.thickness.value = .10;
    occlusion.samples.value = 16;
    // Fade weak obscurance while retaining the table and ear contacts.
    const obscurance = occlusion.getTextureNode().r.oneMinus();
    const visibility = obscurance.mul(obscurance.smoothstep(.055,.19)).mul(.48).oneMinus();
    const closeup = createDetailInset(THREE, renderer, scene, bedCenter, { anchor: insetAnchor });
    const beauty = color.mul(vec4(vec3(visibility), 1));
    pipeline.outputNode = closeup.composite(beauty);
    const shadowLights = [];
    scene.traverse(object => {
        if (object.isLight && object.castShadow && object.shadow) shadowLights.push(object);
    });
    let effect;
    function getEffect() {
        return effect ??= createUtensilHighlight(THREE, renderer, camera, depth, pipeline.outputNode);
    }
    return {
        setInsetAnchor(anchor) { closeup.setAnchor(anchor); },
        highlight(target, options) { getEffect().play(target, options); },
        render(insetSpec = 0) {
            const renderedInset = closeup.render(insetSpec);
            // The inset pass already rendered this frame's 4096x4096 directional shadow map.
            // Reuse it in the main pass instead of rasterizing the shadow map twice per frame.
            const savedAuto = renderedInset ? shadowLights.map(light => light.shadow.autoUpdate) : null;
            if (savedAuto) {
                for (const light of shadowLights) light.shadow.autoUpdate = false;
            }
            try {
                if (effect) return effect.render(performance.now(), pipeline);
                pipeline.render();
                return Infinity;
            } finally {
                if (savedAuto) {
                    shadowLights.forEach((light, i) => { light.shadow.autoUpdate = savedAuto[i]; });
                }
            }
        },
        dispose() {
            closeup.dispose();
            effect?.dispose();
            pipeline.dispose();
            scenePass.dispose();
            occlusion.dispose();
        }
    };
}
