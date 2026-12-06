import { LinearFilter } from 'three/webgpu';
import { bool, cameraProjectionMatrix, cameraViewMatrix, float, modelWorldMatrix, positionWorld, screenUV, vec3, viewportTexture, wgsl, wgslFn } from 'three/tsl';

import { profile } from './carafe-profile.js';
import { bloomLiftWGSL } from './bloom-profile.js';
export { profile };

const glassMath = wgsl(`
const shell_outline = array<vec2f,${profile.length}>(${profile.map(([r,h]) => 'vec2f('+r+', '+h+')').join(', ')});
fn wallHit(p:vec3f, d:vec3f, inner:bool) -> vec4f {
  var result = vec4f(0,1,0,30);
  let thickness = select(0.0, 0.011, inner);
  for(var i=1; i<${profile.length-1}; i++) {
    let a=shell_outline[i]; let b=shell_outline[i+1];
    if (inner && b.y<0.035) { continue; }
    let k=(b.x-a.x)/(b.y-a.y);
    let rad=a.x-thickness+k*(p.y-a.y);
    let sk=k*d.y;
    let qa=dot(d.xz,d.xz)-sk*sk;
    let qb=dot(p.xz,d.xz)-rad*sk;
    let det=qb*qb-qa*(dot(p.xz,p.xz)-rad*rad);
    if (det<0 || abs(qa)<0.00001) { continue; }
    let roots=(-vec2f(qb)+vec2f(-1,1)*sqrt(det))/qa;
    for(var j=0; j<2; j++) {
      let t=roots[j];
      if (t<=0.00032 || t>=result.w) { continue; }
      let hit=p+d*t;
      if (hit.y<a.y || hit.y>b.y || (inner && hit.y<0.035)) { continue; }
      var before=k; var after=k;
      if (i>1) { let v=shell_outline[i-1]; before=(a.x-v.x)/(a.y-v.y); }
      if (i<${profile.length-2}) { let v=shell_outline[i+2]; after=(v.x-b.x)/(v.y-b.y); }
      let slope=mix(0.5*(before+k),0.5*(k+after),(hit.y-a.y)/(b.y-a.y));
      let lateral=normalize(hit.xz);
      result=vec4f(normalize(vec3f(lateral.x,-slope,lateral.y)),t);
    }
  }
  if (abs(d.y)>0.00001) {
    let t=(select(0.008,0.035,inner)-p.y)/d.y;
    if (t>0.00032 && t<result.w && length((p+t*d).xz)<select(0.279,0.33,inner)) {
      result=vec4f(0,-1,0,t);
    }
  }
  return result;
}
fn glassFresnel(ci0:f32,n1:f32,n2:f32)->f32 {
  let ci=clamp(ci0,0,1);
  let sin2=(n1/n2)*(n1/n2)*(1-ci*ci);
  if(sin2>=1){return 1;}
  let ct=sqrt(1-sin2);
  let rs=(n1*ci-n2*ct)/max(n1*ci+n2*ct,0.00001);
  let rp=(n2*ci-n1*ct)/max(n2*ci+n1*ct,0.00001);
  return (rs*rs+rp*rp)*0.5;
}
fn stripReturn(p:vec3f,d:vec3f,center:vec3f,halfSize:vec2f)->f32 {
  let facing=normalize(vec3f(0,0.462,0)-center);
  let den=dot(d,facing);
  let t=dot(center-p,facing)/min(-0.0001,den);
  let delta=p+t*d-center;
  let side=normalize(cross(vec3f(0,1,0),facing));
  let coords=abs(vec2f(dot(delta,side),dot(delta,cross(facing,side))))/halfSize;
  let feather=vec2f(1)-smoothstep(vec2f(0.12,0.42),vec2f(1.30,1.08),coords);
  return select(0.0,feather.x*feather.y,den< -0.001 && t>0);
}
fn returnLight(p:vec3f,d:vec3f)->vec3f {
  let room=mix(vec3f(0.16,0.15,0.14),vec3f(0.28,0.29,0.31),smoothstep(-0.26,0.72,d.y));
  let side=stripReturn(p,d,vec3f(-1.85,0.962,1.35),vec2f(0.155,1.20));
  let rim=stripReturn(p,d,vec3f(1.77,0.912,-1.0),vec2f(0.195,0.85));
  return room+vec3f(2.05,2.00,1.91)*side+vec3f(1.64,1.71,1.83)*rim;
}
fn distantCard(d:vec3f,center:vec3f,extent:vec2f)->f32 {
  let axis=normalize(center);
  let right=normalize(cross(vec3f(0,1,0),axis));
  let facing=dot(d,axis);
  let dist=abs(vec2f(dot(d,right),dot(d,cross(axis,right))))/max(facing,0.001);
  let feather=vec2f(1)-smoothstep(extent*0.48,extent*1.52,dist);
  return select(0.0,feather.x*feather.y,facing>0);
}
fn frontLight(p:vec3f,d:vec3f)->vec3f {
  let local=returnLight(p,d);
  let window=distantCard(d,vec3f(-0.82,0.29,0.51),vec2f(0.49,0.77));
  let top=distantCard(d,vec3f(0.45,0.85,-0.32),vec2f(0.86,0.33));
  let rim=distantCard(d,vec3f(0.98,0.04,0.18),vec2f(0.135,0.68));
  return local+vec3f(1.18,1.15,1.09)*window+vec3f(0.89,0.87,0.83)*top+vec3f(0.65,0.70,0.77)*rim;
}
fn blownNormal(p:vec3f,n:vec3f)->vec3f {
  let lat=normalize(p.xz+vec2f(0.000001));
  let tan=vec3f(-lat.y,0,lat.x);
  let a=atan2(lat.y,lat.x);
  let twist=0.0055*sin(5*a+10*p.y)+0.0026*sin(13*a-16*p.y);
  return normalize(n+tan*twist+vec3f(0,0.0040*sin(6*a+21*p.y),0));
}
fn enterMedium(d:vec3f,n:vec3f,n1:f32,n2:f32) -> vec4f {
  let ray = refract(d,n,n1/n2);
  if(dot(ray,ray)<0.001) { return vec4f(reflect(d,n), 0); }
  let f=glassFresnel(dot(-d,n),n1,n2);
  return vec4f(normalize(ray),1-f);
}
fn backgroundDistance(p:vec3f,d:vec3f) -> f32 {
  var dist=6.0;
  // In this studio the opaque surfaces behind the server are the wall, worktop and scale.
  if (d.z < -0.001) { let t=(-3.18-p.z)/d.z; if(t>0) {dist=min(dist,t);} }
  if (d.y < -0.001) {
    let table=(-0.118-p.y)/d.y;
    if(table>0) { dist=min(dist,table); }
    let scaleTop=-p.y/d.y;
    let xz=(p+d*scaleTop).xz;
    if(scaleTop>0 && abs(xz.x)<0.63 && abs(xz.y+0.042)<0.475) {dist=min(dist,scaleTop);}
  }
  return dist;
}
`);

export const glassExit = wgslFn(`
fn carafeExit(p:vec3f,n0:vec3f,eye:vec3f,texcoord:vec2f,level:f32,rod:bool,mvp:mat4x4f) -> mat4x4f {
  let n=select(blownNormal(p,normalize(n0)),normalize(n0),rod);
  let axis=normalize(dpdx(p)*dpdy(texcoord.x)-dpdy(p)*dpdx(texcoord.x)+vec3f(1e-12));
  let dir=normalize(p-eye);
  var ray=enterMedium(dir,n,1,1.47);
  let frontReflect=1-ray.w;
  let primary=frontReflect*frontLight(p,reflect(dir,n));
  var returnDir=reflect(dir,n);
  var pos=p;
  var transmission=ray.w;
  var path=0.0;
  var hitLiquid=false;
  if (rod) {
    let thickness=0.036*(1+0.4*(1-smoothstep(0.006,0.074,min(texcoord.y,1-texcoord.y))));
    let lateral=ray.xyz-axis*dot(ray.xyz,axis);
    let chord=clamp(-2*thickness*dot(n,lateral)/max(dot(lateral,lateral),0.01),0.0001,thickness*5);
    pos+=ray.xyz*chord;
    let back=normalize(n+lateral*chord/thickness);
    returnDir=reflect(ray.xyz,-back);
    ray=enterMedium(ray.xyz,-back,1.47,1);
    transmission*=ray.w;
    path=chord;
  } else {
    let inner=wallHit(pos,ray.xyz,true);
    if (inner.w<30) {
      pos+=inner.w*ray.xyz;
      path+=inner.w;
      hitLiquid=pos.y<level;
      returnDir=reflect(ray.xyz,inner.xyz);
      ray=enterMedium(ray.xyz,inner.xyz,1.47,select(1.0,1.33,hitLiquid));
      transmission*=ray.w;
      if(!hitLiquid && transmission>0) {
        let rear=wallHit(pos,ray.xyz,true);
        let surface=(level-pos.y)/min(ray.y,-0.00001);
        if (ray.y< -0.00001 && surface>0 && surface<rear.w && length((pos+surface*ray.xyz).xz)<0.415) {
          pos+=surface*ray.xyz; hitLiquid=true;
        } else if(rear.w<30) {
          pos+=rear.w*ray.xyz;
          returnDir=reflect(ray.xyz,-rear.xyz);
          ray=enterMedium(ray.xyz,-rear.xyz,1,1.47);
          transmission*=ray.w;
        }
      }
    }
    if (!hitLiquid && transmission>0) {
      let rear=wallHit(pos,ray.xyz,false);
      if (rear.w<30) {
        path+=rear.w; pos+=rear.w*ray.xyz;
        ray=enterMedium(ray.xyz,-rear.xyz,1.47,1);
        transmission*=ray.w;
      }
    }
  }
  let absorption=exp(-vec3f(0.68,0.18,0.31)*min(path,0.30));
  let secondary=max(1-transmission-frontReflect,0)*absorption*absorption*returnLight(pos,returnDir);
  if (!hitLiquid) { pos+=backgroundDistance(pos,ray.xyz)*ray.xyz; }
  let clip=mvp*vec4f(pos,1);
  let coords=clip.xy/max(clip.w,0.01)*vec2f(0.5,-0.5)+vec2f(0.5);
  return mat4x4f(vec4f(clamp(coords,vec2f(0.001),vec2f(0.999)),transmission,path),
    vec4f(secondary+primary,0),vec4f(0),vec4f(0));
}`, [glassMath]);

export const wetWindow = wgslFn(`fn wet_window(n: vec3f, to_eye: vec3f) -> vec3f {
    let bounce = reflect(-to_eye, n);
    let back = normalize(vec3f(-0.13, 0.19, -0.96));
    let across = normalize(cross(vec3f(0.0,1.0,0.0), back));
    let vertical = cross(back, across);
    let alignment = dot(bounce, back);
    let coord = vec2f(dot(bounce,across),dot(bounce,vertical)) / max(alignment,0.01);
    let frame = (1.0-smoothstep(0.052,0.245,abs(coord.x))) * (1.0-smoothstep(0.24,0.62,abs(coord.y)));
    let mullion = smoothstep(0.014,0.051,abs(coord.x-0.03));
    let fresnel = 0.020 + 0.980*pow(1.0-clamp(dot(n,to_eye),0.0,1.0),5.0);
    return vec3f(0.24,0.21,0.167) * fresnel * frame * (0.25+0.75*mullion) * step(0.0,alignment);
}
`);
// Small cohorts of entrained bubbles move out from the jet, turn with the
// surface current, then linger briefly at the meniscus. Birth times follow flow.
export const coffeeBubbles = wgslFn(`fn coffee_bubbles(p: vec2f, radius: f32, t: f32, times: vec4f, peak: f32) -> vec3f {
    var radiance = vec3f(0.0);
    let latest = floor((t-1.28)/0.69);
    for (var i=0; i<7; i++) {
        let id = latest-f32(i);
        if (id<0.0) { break; }
        let seed = fract(0.37+id*0.618034);
        let birth = 1.28+id*0.69+0.12*seed;
        let age = t-birth;
        let exit = birth-0.40;
        let flux = peak*smoothstep(times.x,times.y,exit)*(1.0-smoothstep(times.z,times.w,exit));
        let life = smoothstep(0.0,0.21,age)*(1.0-smoothstep(2.6+seed,4.0+0.48*seed,age))*smoothstep(0.12,0.55,flux);
        if (life<=0.0) { continue; }
        let travel = max(0.0,0.49*(1.0-exp(-age*(0.73+0.2*seed))));
        let dist = min(travel,radius-0.025);
        let theta = 2.39996*id+0.43*age+0.27*sin(0.9*age+5.0*seed);
        let axis = vec2f(cos(theta),sin(theta));
        let side = vec2f(-axis.y,axis.x);
        let origin = vec2f(0.0,0.0)*(1.0-smoothstep(0.14,0.31,dist)) + dist*axis;
        let delta = p-origin;
        let uv = vec2f(dot(delta,side),dot(delta,axis));
        if (abs(uv.x)>0.037 || abs(uv.y)>0.021) { continue; }
        for (var j=0; j<5; j++) {
            let n = f32(j);
            let jitter = fract(0.16+0.618*n+seed*0.63);
            let offset = vec2f((n-2.0)*(0.0090+0.0013*age),0.0095*sin(4.1*n+seed*5.8));
            let cap_radius = (0.0033+0.0061*jitter)*smoothstep(-0.05,0.27,age);
            let cap = (uv-offset)/max(0.001,cap_radius);
            let rr = dot(cap,cap);
            if (rr<1.35) {
                let mask = (1.0-smoothstep(0.64,1.35,rr))*life;
                let normal_xz = cap.x*side+cap.y*axis;
                let spec = normal_xz-vec2f(-0.46,-0.36);
                let glint = exp(-12.0*dot(spec,spec));
                let ring = exp(-18.0*(rr-0.69)*(rr-0.69));
                radiance = max(radiance,mask*(vec3f(0.020,0.008,0.002)+ring*vec3f(0.18,0.090,0.030)+glint*vec3f(0.56,0.46,0.32)));
            }
        }
    }
    return radiance;
}
`);

const surfaceMath = wgsl(`// The continuous jet sheds short capillary arcs. When the outlet separates into
// drops, each impact launches a damped crest at the same cadence as the falling drop.
fn filter_history(t:f32,times:vec4f,peak:f32)->f32 {
    return peak*smoothstep(times.x,times.y,t)*(1.0-smoothstep(times.z,times.w,t));
}
// Vertical displacement and radial slope of a single landed drop. The two
// lobes displace coffee to either side of the crest without raising the pool.
fn impact_wave(r:f32, age:f32)->vec2f {
    if (age<=0.0 || age>=1.05) {return vec2f(0.0);}
    let width=0.021+0.020*age;
    let x=(r-0.52*age)/width;
    let x2=x*x;
    let env=0.0024*smoothstep(0.0,0.048,age)*(1.0-smoothstep(0.60,1.05,age))*exp(-3.2*age-x2);
    return env*vec2f(1.0-2.0*x2,(4.0*x*x2-6.0*x)/width);
}
fn free_surface(p: vec2f, radius: f32, h: f32, q: f32, t: f32, times: vec4f, peak: f32, tail:vec2f) -> vec3f {
    let jet = vec2f(0.0, 0.0);
    let d = p - jet;
    let r = sqrt(dot(d,d) + 0.000004);
    let ray = d/r;
    let radial = max(length(p),0.0001);
    let wall_distance = max(radius-radial,0.0);
    // Keep the first tiny pool above the inner glass floor, including the
    // trough of each ripple. The shallow film develops a meniscus as it spreads.
    let base_height = max(h,0.05112);
    let depth = base_height-0.05032;
    let shallow = smoothstep(0.0008,0.005,depth);
    let meniscus = min(0.0065,0.6*depth)*smoothstep(0.015,0.13,radius)*exp(-wall_distance/0.010);
    let wall_slope = (meniscus/0.010)*p/radial;
    let fall_time = (sqrt(0.0081+19.62*(0.906-h))-0.09)/9.81;

    // Vary the direction of the outgoing wake as the central jet pulses.
    let launch = t - fall_time - r/0.55;
    let source = filter_history(launch,times,peak);
    let bend = dot(d,vec2f(14.0,7.8))+0.86*t;
    let phase = 34.0*launch+0.9*sin(8.4*launch)+1.05*sin(bend);
    let phase_slope = -(34.0+7.56*cos(8.4*launch))*ray/0.55 + 1.05*cos(bend)*vec2f(14.0,7.8);
    let arc_axis = -0.58+0.65*sin(1.14*t)+0.19*sin(3.2*t);
    let lead = vec2f(cos(arc_axis),sin(arc_axis));
    let arc = smoothstep(-0.64,0.69,dot(ray,lead));
    let build = smoothstep(0.018,0.060,r);
    let fade = exp(-8.7*r);
    let power = 0.0058*source*smoothstep(0.15,0.50,source)*(0.10+0.90*arc);
    let u = clamp((r-0.018)/0.042,0.0,1.0);
    let env = power*fade*build;
    let denv = power*fade*(6.0*u*(1.0-u)/0.042-8.7*build);
    let crest = sin(phase)+0.21*sin(1.62*phase+0.8);
    let wake = env*crest;
    let wake_slope = denv*crest*ray + env*(cos(phase)+0.3402*cos(1.62*phase+0.8))*phase_slope;

    // One weak pulse per detached drop, retarded by both its fall and travel to p.
    let emit = t-fall_time-r/0.47-times.x;
    let drop_id = floor(emit/0.16);
    let drop_flow = filter_history(times.x + drop_id*0.16,times,peak);
    let pulse = (fract(emit/0.16)-0.05)/0.20;
    let packet = exp(-pulse*pulse);
    let drop_energy = smoothstep(0.00,0.10,drop_flow)*(1.0-smoothstep(0.17,0.53,drop_flow))*step(0.0,emit);
    let drop_env = 0.0024*drop_energy*exp(-9.5*r);
    let drop = drop_env*packet;
    let drop_slope = drop*ray*(-9.5+2.0*pulse/(0.47*0.16*0.20));

    let jet_pulse = 0.90+0.075*sin(25.0*(t-fall_time))+0.025*sin(41.7*(t-fall_time));
    let arriving = filter_history(t-fall_time,times,peak);
    let drive = arriving*smoothstep(0.10,0.39,arriving)*mix(1.0,jet_pulse,smoothstep(0.10,0.30,q));
    let crater = -0.016*exp(-dot(d,d)/0.00058);
    let rim_dist = (r-0.031)/0.014;
    let rim = 0.0040*exp(-rim_dist*rim_dist);
    let pit_slope = crater*(-2.0*d/0.00058) - rim*(2.0*rim_dist/0.014)*ray;
    let boundary = smoothstep(0.0,0.035,wall_distance);
    let impact = impact_wave(r,tail.x)+impact_wave(r,tail.y);
    let displacement = shallow*boundary*(wake+drop+drive*(crater+rim)+impact.x);
    let trough_limit = 0.0008-depth;
    let height = base_height+meniscus+max(trough_limit,displacement);
    let slope = wall_slope+shallow*boundary*(wake_slope+drop_slope+drive*pit_slope+impact.y*ray)*step(trough_limit,displacement);
    return vec3f(height,slope);
}
`);
export const surfacePosition = wgslFn(`fn coffeePosition(p:vec3f,r:f32,h:f32,q:f32,t:f32,times:vec4f,peak:f32,tail:vec2f)->vec3f {
  let xz=p.xz*r;
  return vec3f(xz.x,free_surface(xz,r,h,q,t,times,peak,tail).x,xz.y);
}`,[surfaceMath]);
export const surfaceNormal = wgslFn(`fn coffeeNormal(p:vec2f,r:f32,h:f32,q:f32,t:f32,times:vec4f,peak:f32,tail:vec2f)->vec3f {
  let field=free_surface(p,r,h,q,t,times,peak,tail);
  return normalize(vec3f(-field.y,1.0,-field.z));
}`,[surfaceMath]);
const brewOptics = wgsl(`// Intersect the reflected ray with the back of the set. A finite pane moves
// across the wave normals with the camera. The ceramic foot shades steep rays.
fn reflected_room(p: vec3f, d: vec3f) -> vec3f {
    let travel = (-3.18-p.z)/min(d.z,-0.001);
    let hit = (p+d*travel).xy;
    let panel = hit-vec2f(-0.54,1.08);
    let width = abs(panel.x + 0.11*panel.y);
    let pane = (1.0-smoothstep(0.065,0.32,width))
               * (1.0-smoothstep(0.44,0.91,abs(panel.y))) * smoothstep(0.0,0.12,-d.z);
    let shade = (0.837-p.y)/max(d.y,0.001);
    let open_sky = smoothstep(0.27,0.43,length((p+shade*d).xz));
    let wall = smoothstep(-0.30,0.35,d.y);
    let room = mix(vec3f(0.107,0.099,0.091),vec3f(0.15,0.15,0.16),wall);
    let window = vec3f(0.61,0.59,0.55)*pane;
    return mix(vec3f(0.060,0.049,0.040),room+window,open_sky);
}

// The side, heel and optical path use the same measured inner meridian as the
// mesh. The first two points are the flat floor, hence segment one is skipped.
fn section_radius(y: f32) -> f32 {
    ${profile.slice(2).map(([r, y], i) => {
        const [a, lo] = profile[i + 1];
        return `if (y <= ${y}) { return mix(${a}, ${r}, clamp((y - ${lo}) / ${y-lo}, 0.0, 1.0)); }`;
    }).join('\n    ')}
    return ${profile.at(-1)[0]};
}
`);

// Traverse the liquid from its visible interface to the first of the free
// surface, glass floor or glass wall. up and h also support a tilted carafe.
const brewRay = wgslFn(`fn liquid_ray(p:vec3f, ray:vec3f, n:vec3f, up:vec3f, h:f32, footprint:f32) -> vec4f {
    let d = refract(ray, n, 1.0/1.333);
    var hi = 1.24;
    if (d.y < -0.00001) { hi = min(hi,max((0.05032-p.y)/d.y,0.0)); }
    let climb = dot(d,up);
    if (climb > 0.00001) { hi = min(hi,max((h-dot(p,up))/climb,0.0)); }
    let end = p+d*hi;
    if (length(end.xz) > footprint*section_radius(end.y)) {
        var lo = 0.0;
        for (var i=0; i<8; i++) {
            let t = 0.5*(lo+hi);
            let q = p+d*t;
            if (length(q.xz)>footprint*section_radius(q.y)) { hi=t; } else { lo=t; }
        }
        hi = 0.5*(lo+hi);
    }
    return vec4f(d*hi,hi);
}`,[brewOptics]);

const brewLookup = wgslFn(`fn liquid_backdrop_uv(p:vec3f, path:vec4f, mvp:mat4x4f, screen:vec2f) -> vec2f {
    let clip = mvp*vec4f(p+path.xyz,1.0);
    let projected = clip.xy/max(clip.w,0.001)*vec2f(0.5,-0.5)+0.5;
    return clamp(screen+clamp(projected-screen,vec2f(-0.06),vec2f(0.06)),vec2f(0.001),vec2f(0.999));
}`);

const transmittedBrew = wgslFn(`fn transmitted_brew(background:vec3f, path:f32, p:vec3f, to_eye:vec3f, n:vec3f, top:bool, water:bool, firstFiltrate:f32, thinFlow:bool) -> vec3f {
    // Per scene length (7.4 units/metre). A millimetre of filter coffee
    // transmits the grain of the scale, while a centimetre absorbs most blue.
    let coffee = vec3f(10.5,25.5,52.0)+firstFiltrate*vec3f(4.0,30.5,47.0);
    let extinction = select(coffee,vec3f(0.15,0.050,0.027),water);
    let scattered = select(vec3f(0.027,0.0105,0.0037),vec3f(0.075,0.092,0.097),water);
    // The single backdrop lookup cannot resolve the internal returns of a
    // millimetre-scale curled sheet. Calibrate its effective optical depth
    // across the thicker middle, leaving the wet edges and clear water open.
    let core = select(0.0,smoothstep(0.001,0.022,path),thinFlow && !water);
    let through = exp(-path*(1.0+2.25*core)*extinction);
    let body = background*through+scattered*(1.0-through);
    // The outer glass already supplies the strong glass/air reflection.
    // Only the exposed liquid surface needs the full air/water Fresnel term.
    let grazing = pow(1.0-clamp(dot(n,to_eye),0.0,1.0),5.0);
    let reflectance = select(0.003+0.042*grazing,0.0204+0.9796*grazing,top);
    return mix(body,reflected_room(p,reflect(-to_eye,n)),reflectance);
}`,[brewOptics]);

// Both the wall and its free surface read the same pre-liquid image. Liquids
// render at opaque order 2, after the set and before the glass takes its own
// independent opaque snapshot. A frame can be sampled in any playback order.
const liquidBackdrop = viewportTexture();
liquidBackdrop.value.minFilter = liquidBackdrop.value.magFilter = LinearFilter;
export function createBrewRadiance({point, ray, normal, up=vec3(0,1,0), height,
    surface, water=bool(false), worldNormal=normal, worldView=ray.negate(), footprint=float(1), firstFiltrate=float(0),
    pathOverride, thinFlow=bool(false)}) {
  const path = (pathOverride ?? brewRay(point,ray,normal,up,height,footprint)).toVar();
  const mvp = cameraProjectionMatrix.mul(cameraViewMatrix).mul(modelWorldMatrix);
  const uv = brewLookup(point,path,mvp,screenUV);
  const background = liquidBackdrop.sample(uv).rgb;
  return transmittedBrew(background,path.w,positionWorld,worldView,worldNormal,surface,water,firstFiltrate,thinFlow);
}

const bedMath = wgsl(`
${bloomLiftWGSL}
fn brewHash(p:vec2f) -> f32 {
  var q=fract(p.xyx*vec3f(0.1031,0.1137,0.1379));
  q+=vec3f(dot(q,q.yzx+vec3f(17.71)));
  return fract((q.x+q.z)*q.y);
}
fn brewNoise(p:vec2f)->f32 {
  let i=floor(p); let f=fract(p);
  let v=f*f*(vec2f(3)-2*f);
  return mix(mix(brewHash(i),brewHash(i+vec2f(1,0)),v.x),
    mix(brewHash(i+vec2f(0,1)),brewHash(i+vec2f(1)),v.x),v.y);
}
fn shoreDist(p:vec2f,nozzle:vec2f,sat:f32)->f32 {
  let center=mix(nozzle,vec2f(0.01,-0.012),smoothstep(0.1,0.72,sat));
  return length((p-center)*vec2f(1.04,0.96))+0.094*(brewNoise(p*8+vec2f(3))-0.5)+0.036*(brewNoise(p*27)-0.5);
}
fn wakePulse(p:vec2f,nozzle:vec2f,t:f32,frequency:f32,phase:f32)->f32 {
  let clock=(t-0.72)*frequency+phase;
  let age=fract(clock);
  let d=p-nozzle;
  let angular=brewNoise(d*13+vec2f(floor(clock)*0.73+phase*7));
  let crest=(length(d)+0.014*(angular-0.5)-age*0.30)/(0.011+age*0.013);
  return (1-crest*crest)*exp(-0.68*crest*crest)*smoothstep(0.27,0.76,angular)*sin(3.14159*age)*(1-age);
}
// Local coordinates span a diameter of one. cap carries the bloom footprint,
// its lift, the fraction of the first foam cap remaining, and bed drainage.
fn wetHeight(p:vec2f,params:vec4f,nozzle:vec2f,cap:vec4f)->f32 {
  let jet=p-nozzle;
  let r=length(jet);
  let pit=exp(-dot(jet,jet)/0.00088);
  let lip=(r-.041)/.017;
  let dimple=-.019*pit+.004*exp(-lip*lip);
  let ground=.006+.0035*brewNoise(p*18);
  let crown=ground+firstBloomHeight(2*p,cap.xy)+params.y*.55*dimple;
  if (cap.z>=1.0) { return crown; }
  // Fines cling higher on the paper; a shallow, uneven hollow drains last.
  let bank=smoothstep(.21,.49,length(p+vec2f(.019,-.027))+.063*(brewNoise(p*9)-.5));
  let settled=.0015+(.033+.012*brewNoise(p*10))*bank+.008*brewNoise(p*14);
  return mix(settled,crown,cap.z);
}
fn freeSurfaceRelief(p:vec2f,rim:f32,params:vec4f,nozzle:vec2f)->f32 {
  let jet=p-nozzle;
  let pit=exp(-dot(jet,jet)/.00125);
  let crest=.0029*wakePulse(p,nozzle,params.x,1.57,.14)+.0018*wakePulse(p,nozzle,params.x,2.28,.71);
  return .0036*smoothstep(.973,1.0,rim)+params.y*(crest-.009*pit);
}

// Backtrace a surface patch through the current. Surface travel includes the
// extra circulation of a repeated pour and settles when the jet is closed.
fn foamCoords(p:vec2f,nozzle:vec2f,flow:f32,transport:f32)->vec2f {
  let d=p-nozzle;
  let shear=flow*exp(-26.0*dot(d,d));
  let pulled=p-shear*(.30*d+.49*vec2f(-d.y,d.x));
  let centered=pulled-vec2f(-.045,.025);
  let travel=transport*.017;
  let mobility=exp(-9.0*dot(centered,centered));
  let angle=.48*sin(travel*.61)*mobility;
  let cs=cos(angle); let sn=sin(angle);
  let advected=vec2f(cs*centered.x+sn*centered.y,-sn*centered.x+cs*centered.y);
  let drift=mobility*vec2f(.067*sin(travel),.042*sin(.73*travel));
  let warp=vec2f(brewNoise(advected*4.1+vec2f(1.2,4.1)+drift),brewNoise(advected*4.6+vec2f(9.2,3.4)-drift))-.5;
  return advected+drift+warp*.085;
}

// Dark gas vents in the foam have a fine raised meniscus. Fade subpixel
// relief in the wide camera while keeping the close-up's pores legible.
fn gasPores(p:vec2f,t:f32,freq:f32,seed:f32,activity:f32,footprint:f32)->vec3f {
  let cell=p*freq+vec2f(seed);
  let id=floor(cell);
  let rnd=brewHash(id+vec2f(seed));
  let offset=vec2f(brewHash(id+.21),brewHash(id+17.3));
  let d=fract(cell)-(.30+.40*offset);
  let age=fract(t*(.09+.19*rnd)+offset.y);
  let cycle=smoothstep(.04,.49,age)*(1.0-smoothstep(.80,.93,age));
  let radius=mix(.105,.292,rnd)*mix(.6+.28*offset.x,cycle,activity);
  let width=max(.025,footprint*freq*.64);
  let dist=length(d)-radius;
  let population=select(smoothstep(.24,.60,rnd),smoothstep(.59,.83,rnd),freq<10.0);
  let density=population*smoothstep(.018,.070,radius);
  let inside=(1.0-smoothstep(-width,width,dist))*density;
  let band=dist/max(.05,width);
  let rim=exp(-band*band)*density;
  let resolved=1.0-smoothstep(.16,.72,footprint*freq);
  return vec3f(inside*resolved,rim*resolved,(rim*.032-inside*.037)*resolved/freq);
}

// Saturated particles pack together, with occasional larger angular chips
// catching light. The chip relief is filtered at the current pixel size.
fn settledGrains(p:vec2f,width:f32)->vec3f {
  let warp=vec2f(brewNoise(p*24.0),brewNoise(p*27.0+7.1));
  let cell=112.0*vec2f(.83*p.x+.56*p.y,-.56*p.x+.83*p.y)+1.85*warp;
  let id=floor(cell); let grit=brewHash(id+6.72);
  let dc=fract(cell)-(.19+.62*vec2f(brewHash(id+3.7),brewHash(id+8.1)));
  let angle=grit*6.283; let axis=vec2f(cos(angle),sin(angle));
  let along=dot(dc,axis); let across=dot(dc,vec2f(-axis.y,axis.x));
  let cut=abs(along)*.85+abs(across)*1.40;
  let radius=.22+.20*grit;
  let aa=clamp(65.0*width,.04,.43);
  let face=(1.0-smoothstep(radius-aa,radius+aa,cut))*(1.0-smoothstep(.65,1.45,width*112.0));
  let gritShade=.63*brewNoise(p*80.0+warp*.42)+.37*brewNoise(p*28.0);
  let top=face*(.47+.53*smoothstep(-.14,.20,along))*smoothstep(.25,.76,brewHash(id+2.19));
  return vec3f(gritShade,top,.00053*gritShade+.0011*top);
}
`);
export const bedPosition = wgslFn(`fn raisedGround(p:vec3f,params:vec4f,nozzle:vec2f,cap:vec4f)->vec3f {
  return p+vec3f(0,wetHeight(p.xz,params,nozzle,cap),0);
}`,[bedMath]);
export const bedNormal = wgslFn(`fn wetGroundNormal(p:vec2f,params:vec4f,nozzle:vec2f,cap:vec4f)->vec3f {
  let dx=vec2f(.003,0); let dz=dx.yx;
  return normalize(vec3f(wetHeight(p-dx,params,nozzle,cap)-wetHeight(p+dx,params,nozzle,cap),.006,
                         wetHeight(p-dz,params,nozzle,cap)-wetHeight(p+dz,params,nozzle,cap)));
}`,[bedMath]);

export const poolRelief = wgslFn(`fn dripperRelief(p:vec2f,rim:f32,params:vec4f,nozzle:vec2f)->f32 {
  return freeSurfaceRelief(p,rim,params,nozzle);
}`,[bedMath]);

export const bedAppearance = wgslFn(`fn wetAppearance(p:vec2f,params:vec4f,nozzle:vec2f,cap:vec4f,transport:f32,water:bool,rimDistance:f32)->mat3x3f {
  let t=params.x; let flow=params.y; let drain=cap.w;
  let shore=shoreDist(p,nozzle,params.z);
  let impact=flow*(1.0-smoothstep(.012,.064,length(p-nozzle)));
  let wet=max(1.0-cap.z,(1.0-smoothstep(-.024,.050,shore-.57*sqrt(params.z)))*smoothstep(.001,.035,params.z));
  let footprint=max(length(dpdx(p)),length(dpdy(p)));
  let fineNoise=mix(brewNoise(p*184),.5,smoothstep(.28,.95,184.0*footprint));
  let grain=.64*fineNoise+.36*brewNoise(p*46);
  let q=foamCoords(p,nozzle,flow,transport);
  let fines=brewNoise(q*67+2.3);
  let cloud=brewNoise(q*6.2+vec2f(3.5,1.1));
  let streak=brewNoise(q*vec2f(9,23)+vec2f(1.25*cloud,-1.55*cloud));
  let breakup=.50*cloud+.32*streak+.18*fines;

  // A joined amber cap first grows out of the dark bed. Replenishment
  // stretches the cap into branching films separated by dark, wet fines.
  let extent=select(cap.x,1.16,cap.x==0.0 && params.z>=1.0);
  let radius=firstBloomRadius(2*p);
  let edge=extent*.70-radius+.31*(cloud-.5)+.090*(fines-.5);
  let capCover=smoothstep(-.06,.10,edge)*smoothstep(.29,.69,extent);
  let foamCap=capCover*(.48+.52*smoothstep(.26,.59,breakup));
  let ribbon=1.0-smoothstep(.035,.19,abs(streak+.38*(cloud-.5)-.53));
  let raft=smoothstep(.48,.69,breakup);
  let interior=1.0-smoothstep(.72,1.0,rimDistance+.12*(.5-cloud));
  let foamRafts=interior*clamp(.83*raft+.40*ribbon+.25*(fines-.5),0.0,1.0);
  // The receding sheet carries its foam with it. Only small flecks of fines
  // stick to the exposed, saturated grounds.
  let residue=.33*smoothstep(.57,.74,breakup)*smoothstep(.28,.63,grain)
    *(1.0-smoothstep(.20,.41,length(p)+.085*(cloud-.5)));
  // The same bloom skin rides first on the swollen grounds, then on the
  // shallow liquor around them. As the pool deepens it breaks into rafts.
  let cover=mix(select(residue,foamRafts,water),foamCap,cap.z);
  let foam=clamp(cover*(1.0-.86*impact),0.0,1.0);
  let activity=mix(select(0.0,max(.12,flow),water),1.0,cap.z)*(1.0-drain);
  let pores=gasPores(q,t,67.0,5.37,activity,footprint);
  let coarse=gasPores(q+.015*(fines-.5),t,9.2,19.76,activity,footprint);
  let holes=clamp(pores.x*.48+coarse.x*.93,0.0,1.0);
  let rim=max(.28*pores.y,coarse.y);

  let dry=mix(vec3f(.021,.0064,.0024),vec3f(.126,.048,.015),grain);
  var damp=mix(vec3f(.007,.0025,.0011),vec3f(.076,.029,.009),smoothstep(.19,.82,grain));
  var groundRelief=(.0019+.00045*drain)*grain;
  if (!water && cap.z < 1.0) {
    let grains=settledGrains(p,footprint);
    let finesColor=mix(vec3f(.010,.0037,.0016),vec3f(.046,.018,.007),grains.x);
    let chips=mix(finesColor,vec3f(.097,.040,.014),grains.y);
    damp=mix(chips,damp,cap.z);
    groundRelief=mix(grains.z,groundRelief,cap.z);
  }
  let liquor=mix(vec3f(.011,.0038,.0014),vec3f(.063,.022,.007),.55*cloud+.45*fines);
  let amber=mix(vec3f(.067,.024,.0065),vec3f(.181,.078,.022),clamp(.60*cloud+.57*fines,0.0,1.0));
  let sediment=smoothstep(.52,.76,.63*fines+.37*fineNoise);
  let film=mix(amber*(1.0-.39*sediment),liquor*.69,holes)+rim*vec3f(.017,.012,.006);
  let bloomPool=(1.0-smoothstep(-.016,.029,shore-.410*sqrt(params.w)))*smoothstep(.001,.035,params.w);
  let openWater=select(cap.z*clamp(.23*bloomPool+impact,0.0,1.0),1.0,water);
  let base=mix(mix(dry,damp,wet),liquor,openWater);
  let rough=mix(mix(.89-.12*grain,.63-.08*grain,wet),.24+.14*cloud,openWater);
  let foamRough=mix(.66+.11*fines,.28,holes);
  let relief=mix(groundRelief,.00027*fines,openWater)*(1.0-foam)
    +foam*(.00052*fines+pores.z+.50*coarse.z);
  let shine=openWater*(1.0-foam)+foam*rim*.21;
  return mat3x3f(mix(base,film,foam),vec3f(mix(rough,foamRough,foam),relief,mix(1.29,1.333,shine)),vec3f(shine,0,0));
}`,[bedMath]);

export const grainNormal = wgslFn(`fn grindAndFoamNormal(p:vec3f,n:vec3f,height:f32)->vec3f {
  let dx=dpdx(p);
  let dy=dpdy(p);
  let rx=cross(dy,n);
  let ry=cross(n,dx);
  let det=dot(dx,rx);
  return normalize(max(abs(det),1e-9)*n-sign(det)*(dpdx(height)*rx+dpdy(height)*ry));
}`);
