import { attribute, float, normalView, positionViewDirection, screenUV, uniform, vec2, viewportOpaqueMipTexture, wgslFn } from 'three/tsl';
import { carafeDischarge } from './carafe-jet.js';
import { pailDrainDistance, pailTrayHeight } from './rinse-pail.js';

export function runoffTravel(x,z) {
  return (pailDrainDistance(x,z)+.018)/.88;
}

// A shallow, corrugated sheet focuses window light onto the ivory substrate.
// The crests first radiate from the impingement point, then bend and stretch
// along the slope. Their troughs transmit less light to the same enamel.
const enamelLight = wgslFn(`fn runoff_caustic(sc:vec2f, t:f32) -> f32 {
  let s=sc.x; let c=sc.y;
  let radius=length(vec2f(s+.035,c*.29));
  let wave=radius*25.0-20.0*t+.95*sin(c*3.4+s*5.0-t*2.3);
  let ribs=cos(wave);
  let crest=smoothstep(.38,.96,ribs);
  let glint=smoothstep(.72,.99,cos(wave*.67+c*8.2+s*2.8-t*1.1));
  let lobe=.5+.5*sin(c*5.9-s*6.8+t*2.4);
  let edge=smoothstep(.56,.9,abs(c));
  return .82+.09*ribs + crest*(.24+.31*lobe)+.19*glint
      - edge*(.12+.09*lobe)+edge*crest*.27;
}`);

// The sheet rides the enamel surface. Each cross-section receives the parcel
// that left the lip one jet flight and one downhill travel time earlier.
export function createRinseRunoff(T, pail, impact) {
  const normal = new T.Vector2(
    pailDrainDistance(impact.x+.001, impact.z)-pailDrainDistance(impact.x-.001, impact.z),
    pailDrainDistance(impact.x, impact.z+.001)-pailDrainDistance(impact.x, impact.z-.001),
  ).normalize();
  const travel = runoffTravel(impact.x,impact.z);
  const rows = 29, columns = 13;
  const geometry = new T.BufferGeometry();
  const positions = new T.Float32BufferAttribute(rows*columns*3, 3).setUsage(T.DynamicDrawUsage);
  const normals = new T.Float32BufferAttribute(rows*columns*3, 3).setUsage(T.DynamicDrawUsage);
  const coverage = new T.Float32BufferAttribute(rows*columns, 1).setUsage(T.DynamicDrawUsage);
  const sheetCoord = new T.Float32BufferAttribute(rows*columns*2, 2).setUsage(T.DynamicDrawUsage);
  geometry.setAttribute('position', positions);
  geometry.setAttribute('normal', normals);
  geometry.setAttribute('coverage', coverage);
  geometry.setAttribute('sheetCoord', sheetCoord);
  const indices = [];
  for (let row=1; row<rows; row++) for (let col=1; col<columns; col++) {
    const k=row*columns+col;
    indices.push(k-columns-1,k-columns,k-1, k-columns,k,k-1);
  }
  geometry.setIndex(indices);

  const material = new T.MeshPhysicalNodeMaterial({
    color: 0x000000, roughness: .095, ior: 1.333, transparent: true, depthWrite: false, side: T.DoubleSide,
  });
  const n = normalView.normalize();
  const grazing = float(1).sub(n.dot(positionViewDirection.normalize()).abs().clamp(0,1));
  const reflectance = grazing.pow(5).mul(.98).add(.02);
  const offset = vec2(n.x.negate(), n.y).mul(.0023);
  const time = uniform(0);
  material.emissiveNode = viewportOpaqueMipTexture(screenUV.add(offset).clamp(.002,.998),0).rgb
    .mul(reflectance.oneMinus()).mul(enamelLight(attribute('sheetCoord','vec2'),time));
  material.opacityNode = attribute('coverage','float');
  const sheet = new T.Mesh(geometry, material);
  sheet.name='Rinse runoff into drain';
  sheet.frustumCulled=false;
  sheet.renderOrder=1;
  sheet.visible=false;
  pail.add(sheet);

  return function update(t, onset, cutoff, flight, amountScale=1) {
    const clock=t-flight, age=clock-onset;
    sheet.visible=amountScale>0 && age>0 && clock<cutoff+travel;
    if (!sheet.visible) return;
    time.value=age;
    const head=Math.min(1, age/travel);
    const tail=Math.max(-.28*Math.min(1,age/.045), (clock-cutoff)/travel);
    for (let row=0; row<rows; row++) {
      // Include the small upstream lobe where the jet spreads on impact.
      const s=tail+(head-tail)*row/(rows-1);
      const rate=amountScale*carafeDischarge(clock-Math.abs(s)*travel,onset,cutoff);
      const strength=Math.sqrt(rate);
      const span=Math.sqrt(Math.max(0,1-(Math.min(0,s)/.28)**2));
      const width=(.041+.026*Math.exp(-((s-.30)**2)/.10))*strength*span;
      for (let col=0; col<columns; col++) {
        const k=row*columns+col, cross=2*col/(columns-1)-1;
        const lateral=cross*width*(1+.064*Math.sin(12.7*age-6*s+cross));
        const seedX=impact.x+normal.y*lateral, seedZ=impact.z-normal.x*lateral;
        // Offset streamlines encounter the curved slot at different distances.
        // Follow each one just over its near edge and down the inside wall.
        const length=pailDrainDistance(seedX,seedZ)+.018;
        const nx=(pailDrainDistance(seedX+.001,seedZ)-pailDrainDistance(seedX-.001,seedZ))/.002;
        const nz=(pailDrainDistance(seedX,seedZ+.001)-pailDrainDistance(seedX,seedZ-.001))/.002;
        const x=seedX-s*length*nx, z=seedZ-s*length*nz;
        const edgeDistance=pailDrainDistance(x,z);
        const wetEdge=Math.max(0,1-cross*cross);
        const wave=25*Math.hypot(s+.035,cross*.29)-20*age+.95*Math.sin(cross*3.4+s*5-age*2.3);
        const ripple=.0027*Math.cos(wave)+.0009*Math.sin(8*s-3.8*cross+16*age);
        const film=.0016+strength*wetEdge*(.004+ripple+.004*Math.exp(-26*Math.abs(s)));
        const y=pailTrayHeight(x,z)+film+Math.min(0,edgeDistance)*1.30;
        positions.setXYZ(k,x,y,z);
        sheetCoord.setXY(k,s,cross);
        coverage.setX(k,Math.min(1,5*strength)*Math.min(1,4*wetEdge));
      }
    }
    positions.needsUpdate=coverage.needsUpdate=sheetCoord.needsUpdate=true;
    geometry.computeVertexNormals();
  };
}
