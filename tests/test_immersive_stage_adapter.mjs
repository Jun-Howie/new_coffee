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

test('stage renders actual second-pour flow without freezing while the user speaks', () => {
  const {adapter,calls} = fixture();
  adapter.applyServerState({phase:'pouring',active_pour:2,completed_pours:1,target_pours:2,bloom_seconds:30,step_elapsed:4});
  assert.equal(entries(calls).at(-1)[2].round,2);
  assert.equal(entries(calls).at(-1)[2].bloomSeconds,30);
  assert.equal(entries(calls).at(-1)[2].loopMiddle,true);
  assert.ok(!calls.some(c=>c[0]==='setInteraction'&&c[1]==='listening'));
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
  assert.equal(calls.length,count);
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

test('replay pins the requested node until completion, then catches up to a rollback', async () => {
  const {adapter, calls} = fixture();
  adapter.applyServerState({phase: 'grounds'});
  const replay = adapter.demonstrate('current');
  adapter.applyServerState({phase: 'first_pour'});
  adapter.applyServerState({phase: 'paper'});
  assert.deepEqual(entries(calls).map(row => row[1]), ['add_grounds', 'add_grounds']);
  await replay;
  assert.equal(entries(calls).at(-1)[1], 'place_paper');
  adapter.applyServerState({phase: 'paper', step_elapsed: 8});
  assert.equal(entries(calls).length, 3);
});

test('round two replay runs once and resumes the observed flow', async () => {
  const {adapter, calls} = fixture();
  adapter.applyServerState({phase:'pouring', active_pour:2, completed_pours:1, target_pours:2});
  const replay = adapter.demonstrate('current');
  const options = entries(calls).at(-1)[2];
  assert.equal(options.round, 2);
  assert.equal(options.singlePass, true);
  assert.equal(options.startFrom, 'mid_flow');
  assert.equal(options.loopMiddle, false);
  await replay;
  assert.equal(entries(calls).at(-1)[2].loopMiddle, true);
});

test('an explicitly named demo returns to the current step and ignores an unknown action', async () => {
  const {adapter, calls} = fixture();
  adapter.applyServerState({phase: 'paper'});
  await adapter.demonstrate('rinse');
  await adapter.demonstrate('nope');
  assert.deepEqual(entries(calls).map(row => row[1]), ['place_paper','rinse','place_paper']);
});
