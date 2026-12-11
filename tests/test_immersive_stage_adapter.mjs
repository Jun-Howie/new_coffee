import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createImmersiveStageAdapter, highlightTargetForPhase, highlightTargetForText, introUtensilsForSpeech, speechMentionsStage} from '../src/coffee_helper/static/immersive-stage-adapter.js';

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
  adapter.applyServerState({phase:'acquire',bean:{id:'ethiopia_bensa_washed_74158'}});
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

test('voice listening and answering yield during Q&A while never freezing active step demonstrations', async () => {
  let resolveAction;
  const calls = [];
  const stage = Object.fromEntries(['updateTelemetry','setHardBlocked','setInteraction','clearInteraction'].map(name =>
    [name, (...args) => {calls.push([name, ...args]); return Promise.resolve();}]));
  stage.enterStage = (...args) => {
    calls.push(['enterStage', ...args]);
    return new Promise(resolve => {resolveAction = resolve;});
  };
  stage.finishCurrentAction = () => {calls.push(['finishCurrentAction']); return Promise.resolve();};
  const adapter = createImmersiveStageAdapter(stage);

  adapter.applyServerState({phase: 'rinse'});
  adapter.applyVoiceStatus('listening');
  assert.deepEqual(calls.at(-1), ['setInteraction', 'listening', {owner: 'rtc-voice', held: true}]);
  // While the rinse action is actively playing, speaking step guidance clears rtc-voice instead of freezing with answering
  adapter.applyVoiceStatus('speaking');
  assert.deepEqual(calls.at(-1), ['clearInteraction', 'rtc-voice']);

  // Once the action finishes and settles, speaking enters answering for Q&A gesture + P2 PiP yield
  resolveAction();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), ['setInteraction', 'answering', {owner: 'rtc-voice', held: true}]);
  adapter.applyVoiceStatus('connected');
  assert.deepEqual(calls.at(-1), ['clearInteraction', 'rtc-voice']);
  adapter.applyPlayback({type: 'start', playbackId: 'p1', kind: 'voice'});
  assert.deepEqual(calls.at(-1), ['setInteraction', 'answering', {owner: 'rtc-voice', held: true}]);
  adapter.applyPlayback({type: 'hold', playbackId: 'p1', held: true});
  assert.deepEqual(calls.at(-1), ['setInteraction', 'listening', {owner: 'rtc-voice', held: true}]);
  adapter.applyPlayback({type: 'end', playbackId: 'p1'});
  assert.deepEqual(calls.at(-1), ['clearInteraction', 'rtc-voice']);
});

test('speech-onset sync aligns place_dripper, place_paper, and add_grounds with spoken guidance', async () => {
  const {adapter, calls} = fixture();
  adapter.applyServerState({phase: 'choose_bean', choosing_bean: true});
  // Voice bean selection stays in idle during greeting/water-temp preamble, then triggers place_dripper on the setup sentence
  adapter.applyServerState({phase: 'acquire', bean: {id: 'ethiopia_bensa_washed_74158'}, bean_selection_source: 'voice'});
  assert.deepEqual(entries(calls).map(c => c[1]), ['idle']);
  assert.equal(adapter.syncSpeechStage('好嘞，柑橘绿茶！'), false);
  assert.equal(adapter.syncSpeechStage('先准备九十度的热水，整个冲煮控制在两分半以内。'), false);
  assert.deepEqual(entries(calls).map(c => c[1]), ['idle']);

  adapter.applyVoiceStatus('speaking');
  assert.equal(speechMentionsStage('放好分享壶，然后架上滤杯，我们马上开始冲煮。', 'place_dripper'), true);
  assert.equal(adapter.syncSpeechStage('放好分享壶，然后架上滤杯，我们马上开始冲煮。'), true);
  assert.equal(entries(calls).at(-1)[1], 'place_dripper');
  assert.deepEqual(calls.filter(c => c[0] === 'setInteraction' || c[0] === 'clearInteraction').at(-1), ['clearInteraction', 'rtc-voice']);

  // Subsequent steps: settled paper step replays on step instruction, not on negative Q&A
  adapter.applyServerState({phase: 'paper'});
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(adapter.syncSpeechStage('不放滤纸的话，咖啡粉会直接透过滤杯流进分享壶里。'), false);
  assert.equal(speechMentionsStage('不放滤纸的话，咖啡粉会直接透过滤杯流进分享壶里。', 'place_paper'), false);
  assert.equal(adapter.syncSpeechStage('接下来把滤纸撑开，放进滤杯里，让它贴合杯壁就好。'), true);
  assert.equal(entries(calls).at(-1)[1], 'place_paper');
  await Promise.resolve();
  await Promise.resolve();

  // Grounds step replays in sync when Bearista starts speaking the grounds instruction
  adapter.applyServerState({phase: 'grounds'});
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(adapter.syncSpeechStage('现在这一步是加咖啡粉。把十五克细研磨的咖啡粉倒进滤杯里，倒完轻轻晃一下滤杯。'), true);
  assert.equal(entries(calls).at(-1)[1], 'add_grounds');
});

test('pre-brew utensil introduction picks up kettle, carafe, dripper, paper then hands off to place_dripper', async () => {
  const calls = [];
  const stage = Object.fromEntries(['enterStage','updateTelemetry','setHardBlocked','setInteraction','clearInteraction','highlight'].map(name =>
    [name, (...args) => {calls.push([name, ...args]); return Promise.resolve();}]));
  stage.finishCurrentAction = () => {calls.push(['finishCurrentAction']); return Promise.resolve();};
  stage.presentUtensil = (...args) => {calls.push(['presentUtensil', ...args]); return Promise.resolve();};
  const adapter = createImmersiveStageAdapter(stage);

  adapter.applyServerState({phase: 'choose_bean', choosing_bean: true});
  adapter.applyServerState({phase: 'acquire', bean: {id: 'ethiopia_bensa_washed_74158'}, bean_selection_source: 'voice'});
  adapter.applyVoiceStatus('speaking');
  const introStart = calls.length;

  assert.equal(adapter.syncSpeechStage('这是手冲壶，用来稳定控制水流。'), true);
  assert.equal(adapter.syncSpeechStage('这是分享壶，用来承接咖啡液。'), true);
  assert.equal(adapter.syncSpeechStage('这是滤杯。'), true);
  assert.equal(adapter.syncSpeechStage('这是滤纸，用来过滤细粉。'), true);
  assert.deepEqual(
    calls.slice(introStart).filter(c => c[0] === 'presentUtensil').map(c => c[1]),
    ['kettle', 'carafe', 'dripper', 'paper'],
  );
  assert.ok(!calls.slice(introStart).some(c => c[0] === 'setInteraction' && c[1] === 'answering'));

  assert.equal(adapter.syncSpeechStage('现在先把分享壶放稳，再把滤杯稳稳架在分享壶口上。'), true);
  assert.equal(entries(calls).at(-1)[1], 'place_dripper');

  // Combined sentence extracts utensils in spoken order
  assert.deepEqual(
    introUtensilsForSpeech('开冲前先认识一下器具：这是手冲壶，这是分享壶，这是滤杯，这是滤纸。'),
    ['kettle', 'carafe', 'dripper', 'paper'],
  );
});

test('highlight helpers map all 10 utensils from text and brew phases', () => {
  const cases = [
    ['把分享壶放稳', 'carafe'],
    ['拿起手冲壶绕圈', 'kettle'],
    ['把滤杯架在壶口', 'dripper'],
    ['把滤纸贴紧杯壁', 'paper'],
    ['放在陶瓷垫中央', 'mat'],
    ['放回暂放架上', 'dock'],
    ['从滤纸架取一张', 'rack'],
    ['倒进废水桶里', 'pail'],
    ['用粉杯倒入咖啡粉', 'dose_cup'],
    ['倒入品尝杯即可出杯', 'cup'],
  ];
  for (const [text, expected] of cases) {
    assert.equal(highlightTargetForText(text), expected);
  }
  assert.equal(highlightTargetForPhase('dripper'), 'dripper');
  assert.equal(highlightTargetForPhase('paper'), 'paper');
  assert.equal(highlightTargetForPhase('rinse'), 'kettle');
  assert.equal(highlightTargetForPhase('discard_rinse'), 'pail');
  assert.equal(highlightTargetForPhase('grounds'), 'dose_cup');
  assert.equal(highlightTargetForPhase('done'), 'cup');
});
