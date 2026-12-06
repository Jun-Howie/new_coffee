import assert from 'node:assert/strict';
import {waitForStartupAudio} from '../src/coffee_helper/static/startup-audio.js';
function rig({cancelAt=Infinity,frozen=false}={}) {
  let wall=0,resumes=0;
  const context={state:'suspended',currentTime:0,async resume(){resumes++;this.state='running';}};
  return {context, current:()=>wall<cancelAt,
    options:{now:()=>wall,sleep:async ms=>{wall+=ms;if(!frozen)context.currentTime+=ms/1000;}},
    stats:()=>({wall,resumes})};
}
let r=rig(),result=await waitForStartupAudio(r.context,r.current,r.options);
assert.ok(result.wait_ms>=800&&result.audio_clock_advanced_seconds>=.8);
r=rig({cancelAt:250});assert.equal(await waitForStartupAudio(r.context,r.current,r.options),null);assert.ok(r.stats().wall<=250);
r=rig({cancelAt:0});assert.equal(await waitForStartupAudio(r.context,r.current,r.options),null);assert.equal(r.stats().resumes,0);
r=rig({frozen:true});await assert.rejects(()=>waitForStartupAudio(r.context,r.current,r.options),/音频输出尚未就绪/);assert.equal(r.stats().wall,4000);
r=rig();await waitForStartupAudio(r.context,r.current,r.options);const first=r.stats().wall;await waitForStartupAudio(r.context,r.current,r.options);assert.ok(r.stats().wall-first>=800);
console.log('Startup audio: warmup, cancellation, stopped-clock timeout and repeated starts passed');
