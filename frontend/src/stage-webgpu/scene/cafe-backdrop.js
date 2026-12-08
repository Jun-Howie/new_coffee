import { float, screenSize, screenUV, texture, uniform, vec2, wgslFn } from 'three/tsl';
import cafeUrl from '../assets/lizilizi-cafe.png?url';

// The photograph is already display-referred. Undo r184's ACES transform here
// so the shared HDR pass can tone-map the whole scene just once, including light
// passing through the jet and glass where they overlap the photograph.
const plateRadiance = wgslFn(`
fn plateRadiance(rgb:vec3f, exposure:f32) -> vec3f {
    let invOutput = mat3x3f(vec3f(.643038,.059269,.005962),
                            vec3f(.311187,.931436,.063929),
                            vec3f(.045775,.009295,.930118));
    let invInput = mat3x3f(vec3f(1.764741,-.147028,-.036337),
                           vec3f(-.675778,1.160252,-.162436),
                           vec3f(-.088963,-.013224,1.198773));
    let y = clamp(invOutput * rgb,vec3f(0.0),vec3f(1.0));
    let a = 1.0 - .983729*y;
    let b = .0245786 - (.983729*.432951)*y;
    let c = -.000090537 - .238081*y;
    return invInput * ((sqrt(b*b-4.0*a*c)-b)/(2.0*a)) * (.6/exposure);
}`);

export async function loadCafeBackdrop(THREE, exposure, signal) {
    const response = await fetch(cafeUrl, { signal });
    if (!response.ok) throw new Error(`咖啡馆背景加载失败（HTTP ${response.status}）`);
    const image = await createImageBitmap(await response.blob(), { colorSpaceConversion: 'none' });
    if (signal?.aborted) {
        image.close();
        signal.throwIfAborted();
    }
    const plate = new THREE.Texture(image);
    plate.flipY = false;
    plate.colorSpace = THREE.SRGBColorSpace;
    plate.needsUpdate = true;
    const aspect = image.width / image.height;
    const screenAspect = screenSize.x.div(screenSize.y);
    const cover = vec2(screenAspect.div(aspect).min(1), float(aspect).div(screenAspect).min(1));
    const frame = uniform(new THREE.Vector3(.5, .5, 1));
    const viewportScale = uniform(1);
    const coord = screenUV.sub(.5).mul(cover).mul(frame.z).mul(viewportScale).add(frame.xy);
    const background = plateRadiance(texture(plate, coord).rgb, float(exposure));

    // Map the view past each close subject onto a smaller region of the same room.
    const frames = {
        wide: [.5, .5, 1], bed: [.48, .61, .46], glass: [.50, .70, .34],
        portrait: [.5, .38, .64], cloth: [.50, .64, .47],
    };
    const source = new THREE.Vector3();
    return {
        background, image,
        setViewport(width, height, windowWidth, windowHeight) {
            // The cover scale is set by whichever dimension takes more photo pixels.
            // In fullscreen keep that windowed magnification and reveal the edges.
            viewportScale.value = Math.max(1, Math.max(width / aspect, height) /
                Math.max(windowWidth / aspect, windowHeight));
        },
        setView(view, from, blend) {
            frame.value.fromArray(frames[view] ?? frames.wide);
            if (from && blend < 1) frame.value.lerp(source.fromArray(frames[from] ?? frames.wide),1-blend);
        },
        dispose() { background.dispose(); plate.dispose(); image.close(); },
    };
}
