import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createImmersiveStageAdapter} from '../src/coffee_helper/static/immersive-stage-adapter.js';

function fixture(finish = () => Promise.resolve()) {
  const calls = [];
  const stage = Object.fromEntries(['enterStage','updateTelemetry','setHardBlocked','setInteraction','clearInteraction'].map(name =>
    [name, (...args) => {calls.push([name, ...args]); return Promise.resolve();}]));
  stage.finishCurrentAction = () => {calls.push(['finishCurrentAction']); return finish();};
  return {adapter:createImmersiveStageAdapter(stage),calls};
}
const entries = calls => calls.filter(call => call[0] === 'enterStage');

test('current Omni selects actual setup, keeps pending paper check ordinary and de-duplicates clock updates', () => {
  const {adapter,calls} = fixture();
  adapter.applyServerState({phase:'choose_bean',choosing_bean:true});
  adapter.applyServerState({phase:'acquire',bean:{id:'yunnan'}});
  assert.deepEqual(entries(calls).map(c=>c[1]),['idle','place_dripper']);
  adapter.applyServerState({phase:'paper',pending_actions:['paper_checked']});
  adapter.applyServerState({phase:'paper',pending_actions:['paper_checked'],step_elapsed:10});
  assert.equal(entries(calls).length,3);
  assert.ok(!calls.some(c=>c[0]==='setInteraction'&&c[1]==='fix_paper'));
  assert.deepEqual(calls.filter(c=>c[0]==='updateTelemetry').at(-1)[1],{remaining:undefined,stepElapsed:10});
});

test('round count and bloom time come from the current recipe', () => {
  const {adapter,calls} = fixture();
  adapter.applyServerState({phase:'first_pour',pours:0,target_pours:2,bloom_seconds:20});
  let latest=entries(calls).at(-1);
  assert.equal(latest[1],'pour'); assert.equal(latest[2].round,1); assert.equal(latest[2].loopMiddle,false);
  adapter.applyServerState({phase:'pouring',pours:2,target_pours:3,step_elapsed:8,bloom_seconds:25});
  latest=entries(calls).at(-1);
  assert.equal(latest[2].round,2); assert.equal(latest[2].rounds,3);
  assert.equal(latest[2].loopMiddle,true); assert.equal(latest[2].observedPourSeconds,8);
});

test('normal pour exit waits for the kettle but a new phase retires the pending transition', async () => {
  let release;
  const {adapter,calls}=fixture(()=>new Promise(resolve=>{release=resolve;}));
  adapter.applyServerState({phase:'pouring',pours:1});
  adapter.applyServerState({phase:'wait',pours:1,remaining:20});
  assert.equal(entries(calls).at(-1)[1],'pour');
  adapter.applyServerState({phase:'done',pours:2});
  release(); await Promise.resolve();
  assert.equal(entries(calls).at(-1)[1],'serve');
  assert.ok(!entries(calls).some(c=>c[1]==='bloom'));
});

test('native unlabeled teaching speech follows action; actual question and hold request listening', () => {
  const {adapter,calls}=fixture();
  adapter.applyServerState({phase:'pouring',pours:1});
  calls.length=0;
  adapter.applyPlayback({type:'start',kind:'voice',playbackId:'guide',text:'细水流继续注水，留意粉床。'});
  assert.ok(!calls.some(c=>c[0]==='setInteraction'));
  adapter.applyPlayback({type:'end',playbackId:'guide',reason:'completed'});
  adapter.applyPlayback({type:'start',kind:'voice',playbackId:'answer',text:'可以加牛奶，口感会柔和一些。'});
  assert.equal(calls.filter(c=>c[0]==='setInteraction').at(-1)[1],'answering');
  adapter.applyPlayback({type:'hold',playbackId:'guide',held:true});
  assert.equal(calls.filter(c=>c[0]==='setInteraction').at(-1)[1],'answering');
  adapter.applyPlayback({type:'hold',playbackId:'answer',held:true});
  assert.equal(calls.filter(c=>c[0]==='setInteraction').at(-1)[1],'listening');
  adapter.applyPlayback({type:'end',playbackId:'guide',reason:'interrupted'});
  assert.equal(adapter.getState().playbackId,'answer');
  adapter.applyVoiceStatus({input:'speaking',output:'speaking'});
  assert.equal(calls.filter(c=>c[0]==='setInteraction').at(-1)[1],'listening');
});

test('safety stops water, connection stops stale transitions, disposal accepts no further state', () => {
  const {adapter,calls}=fixture();
  adapter.applyServerState({phase:'pouring',pours:1,rtc_progress:{phase:'pouring',fresh:true,next_action:{key:'stop_water'}}});
  assert.equal(entries(calls).at(-1)[2].mode,'hold');
  assert.ok(calls.some(c=>c[0]==='setInteraction'&&c[1]==='warn_stop_water'));
  adapter.applyServerState({phase:'wait',connection_gap:true});
  assert.equal(adapter.getState().blocked,true);
  adapter.dispose(); const count=calls.length;
  adapter.applyServerState({phase:'pouring'});
  adapter.applyPlayback({type:'start',playbackId:'late',text:'继续注水'});
  assert.equal(calls.length,count);
});

test('safety speech survives state polling and ends only with its matching playback', () => {
  const {adapter,calls}=fixture();
  const state={phase:'pouring',pours:1,rtc_progress:null};
  adapter.applyServerState(state);
  adapter.applyPlayback({type:'start',playbackId:'warning',kind:'guidance',key:'overflow',text:'先停水。'});
  assert.equal(entries(calls).at(-1)[2].mode,'hold');
  calls.length=0;
  adapter.applyServerState({...state,step_elapsed:20});
  assert.ok(!calls.some(c=>c[0]==='clearInteraction'&&c[1]==='playback-safety'));
  adapter.applyPlayback({type:'end',playbackId:'other',reason:'completed'});
  assert.ok(!calls.some(c=>c[0]==='clearInteraction'&&c[1]==='playback-safety'));
  adapter.applyPlayback({type:'end',playbackId:'warning',reason:'completed'});
  assert.ok(calls.some(c=>c[0]==='clearInteraction'&&c[1]==='playback-safety'));
  assert.equal(entries(calls).at(-1)[2].mode,'play');
});

test('fresh user confirmation can unblock lost view, absent vision is harmless', () => {
  const {adapter,calls}=fixture();
  adapter.applyServerState({phase:'paper'});
  assert.equal(adapter.getState().blocked,false);
  adapter.applyServerState({phase:'paper',visual_health:{status:'lost'}});
  assert.equal(adapter.getState().blocked,true);
  adapter.applyServerState({phase:'paper',visual_health:{status:'lost'},voice_confirmation:{source:'user',phase:'paper'}});
  assert.equal(adapter.getState().blocked,false);
  assert.equal(entries(calls).at(-1)[1],'place_paper');
  adapter.applyServerState({phase:'rinse',visual_health:{status:'lost'},voice_confirmation:{source:'user',phase:'paper'}});
  assert.equal(adapter.getState().blocked,true);
});

test('pending preparation and next-round clearance hold the water demonstration', () => {
  const {adapter,calls}=fixture();
  adapter.applyServerState({phase:'first_pour',voice_preparation_pending:true});
  assert.equal(entries(calls).at(-1)[2].mode,'hold');
  adapter.applyServerState({phase:'first_pour',voice_preparation_pending:false});
  assert.equal(entries(calls).at(-1)[2].mode,'play');
  adapter.applyServerState({phase:'next_pour',pours:1,pending_actions:['next_ready']});
  assert.equal(entries(calls).at(-1)[2].mode,'hold');
  adapter.applyServerState({phase:'pouring',pours:2,pending_actions:['paper_checked']});
  assert.equal(entries(calls).at(-1)[2].loopMiddle,false);
});

test('playback recomputation preserves interruption until explicit resumed state', () => {
  const {adapter,calls}=fixture();
  const state={phase:'pouring',pours:1};
  adapter.applyServerState(state,{active:true,interrupted:true});
  calls.length=0;
  adapter.applyPlayback({type:'start',playbackId:'plain',kind:'voice',text:'继续注水。'});
  adapter.applyPlayback({type:'end',playbackId:'plain',reason:'completed'});
  adapter.applyPlayback({type:'start',playbackId:'alarm',kind:'guidance',key:'overflow',text:'停水。'});
  adapter.applyPlayback({type:'end',playbackId:'alarm',reason:'completed'});
  assert.equal(adapter.getState().blocked,true);
  assert.equal(entries(calls).length,0);
  assert.ok(!calls.some(c=>c[0]==='clearInteraction'&&c[1]==='confirm-lock'));
  assert.ok(!calls.some(c=>c[0]==='setHardBlocked'&&c[1]===false));
  adapter.applyServerState(state,{active:true,interrupted:false});
  assert.equal(adapter.getState().blocked,false);
  assert.equal(entries(calls).at(-1)[1],'pour');
});

test('on-demand stage demo replays without taking over the authoritative phase', () => {
  const {adapter, calls} = fixture();
  adapter.applyServerState({phase: 'paper'});
  assert.equal(entries(calls).at(-1)[1], 'place_paper');
  const before = entries(calls).length;
  adapter.demonstrate('rinse');
  adapter.demonstrate('rinse');
  const shown = entries(calls).slice(before);
  assert.equal(shown.length, 2);
  for (const call of shown) {
    assert.equal(call[1], 'rinse');
    assert.equal(call[2].round, 1);
    assert.equal(call[2].rounds, 2);
    assert.equal(call[2].mode, 'play');
    assert.equal(call[2].loopMiddle, false);
    assert.equal(call[2].startFrom, 'begin');
    assert.equal(call[2].transition, 'auto');
  }
  adapter.demonstrate('nope');
  assert.equal(entries(calls).length, before + 2);
  adapter.applyServerState({phase: 'paper', step_elapsed: 4});
  assert.equal(entries(calls).length, before + 2);
  adapter.applyServerState({phase: 'grounds'});
  assert.equal(entries(calls).at(-1)[1], 'add_grounds');
  adapter.applyServerState({phase: 'rinse'});
  assert.equal(entries(calls).at(-1)[1], 'rinse');
  assert.equal(adapter.getState().stageId, 'rinse');
});
