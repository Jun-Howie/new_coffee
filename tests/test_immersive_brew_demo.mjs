import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createImmersiveStageAdapter} from '../src/coffee_helper/static/immersive-stage-adapter.js';
import {createBrewDemo} from '../src/coffee_helper/static/immersive-brew-demo.js';

const host = () => ({dataset: {}});
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(overrides = {}) {
  const calls = [];
  const stage = {ready: Promise.resolve(), on() {}, getState: () => ({acting: false}),
    setLipsyncTrack: track => calls.push(['track', track]), setSpeaking: level => calls.push(['speaking', level]),
    setMood() {}, enterStage() {}, dispose: () => calls.push(['dispose'])};
  const demo = createBrewDemo(host(), {supportsWebGPU: () => true,
    loadStage: async () => ({createBrewStage: () => stage}),
    createAdapter: () => ({applyServerState: (value) => calls.push(['state',value]),
      applyPlayback: value => calls.push(['playback',value])}), ...overrides});
  return {demo,calls,stage};
}

test('latest state and audio survive loading and legacy pose calls do not compete', async () => {
  let ready;
  const {demo,calls,stage} = fixture();
  stage.ready = new Promise(resolve => {ready=resolve;});
  demo.applyServerState({phase:'acquire'}, {active:true});
  demo.applyServerState({phase:'paper'}, {active:true});
  demo.setLipsyncTrack('track');
  demo.setSpeaking(.55);
  demo.show('dripper'); await demo.play('first_pour');
  ready(); await tick();
  assert.deepEqual(calls.filter(row=>row[0]==='state'), [['state',{phase:'paper'}]]);
  assert.ok(calls.some(row=>row[0]==='track'&&row[1]==='track'));
  assert.ok(calls.some(row=>row[0]==='speaking'&&row[1]===.55));
});

test('dispose during loading releases late scene without reattaching state', async () => {
  let ready;
  const {demo,calls,stage} = fixture();
  stage.ready = new Promise(resolve=>{ready=resolve;});
  demo.applyServerState({phase:'paper'},{active:true});
  await tick(); demo.dispose(); ready(); await tick();
  assert.equal(calls.filter(row=>row[0]==='dispose').length,1);
  assert.equal(calls.filter(row=>row[0]==='state').length,0);
});

test('missing WebGPU reports unavailable and does not build a fallback rig', () => {
  const events=[];
  const target=host();
  let loads=0;
  const demo=createBrewDemo(target,{supportsWebGPU:()=>false,onStatus:event=>events.push(event),
    loadStage:async()=>{loads++;throw Error('must not load');}});
  assert.equal(target.dataset.rigStatus,'unavailable');
  assert.deepEqual(events.at(-1),{status:'unavailable',fallback:false});
  demo.applyServerState({phase:'paper'},{active:true});
  demo.show('dripper');
  assert.equal(loads,0);
  assert.equal(demo.highlight('kettle'),false);
});

test('failed GPU startup releases the scene and stays unavailable', async () => {
  const events=[];
  const {demo,calls,stage}=fixture({onStatus:event=>events.push(event)});
  stage.ready=Promise.reject(Error('GPU unavailable'));
  demo.applyServerState({phase:'paper'},{active:true}); await tick();
  assert.equal(calls.filter(row=>row[0]==='dispose').length,1);
  assert.equal(calls.filter(row=>row[0]==='fallback').length,0);
  assert.equal(events.filter(event=>event.status==='unavailable'&&event.fallback===false).length,1);
});

test('temporary microphone hold closes and restores mouth without stopping capture', async () => {
  const {demo,calls} = fixture();
  demo.applyServerState({phase:'pouring'}, {active:true}); await tick();
  demo.setSpeaking(.55);
  demo.applyPlayback({type:'start',playbackId:'heard'});
  demo.applyPlayback({type:'hold',playbackId:'heard',held:true});
  assert.deepEqual(calls.filter(x=>x[0]==='speaking').at(-1),['speaking',0]);
  demo.applyPlayback({type:'hold',playbackId:'heard',held:false});
  assert.deepEqual(calls.filter(x=>x[0]==='speaking').at(-1),['speaking',.55]);
});

test('a paused playback remains held when the GPU scene becomes ready', async () => {
  let ready;
  const {demo,calls,stage}=fixture();
  stage.ready=new Promise(resolve=>{ready=resolve;});
  demo.applyServerState({phase:'pouring'},{active:true});
  demo.setSpeaking(.55);
  demo.applyPlayback({type:'start',playbackId:'old'});
  demo.applyPlayback({type:'hold',playbackId:'old',held:true});
  ready();await tick();
  assert.deepEqual(calls.filter(x=>x[0]==='speaking').at(-1),['speaking',0]);
  assert.deepEqual(calls.filter(x=>x[0]==='playback'), [], 'audio stays outside the motion adapter');
  demo.applyPlayback({type:'start',playbackId:'new'});
  assert.deepEqual(calls.filter(x=>x[0]==='speaking').at(-1),['speaking',.55]);
});

test('beats retain guide context and pause applies the existing state as interrupted', async () => {
  let beat;
  const motions=[];
  const {demo,calls,stage}=fixture({onMotion:value=>motions.push(value)});
  stage.on=(name,handler)=>{if(name==='beat')beat=handler;};
  demo.setContext({grams:18,round:2,remaining:4});
  demo.applyServerState({phase:'next_pour'},{active:true});await tick();
  beat({stage:'pour',beatIndex:1,label:'注水'});
  assert.deepEqual(motions[0],{step:'next_pour',context:{grams:18,round:2,remaining:4},label:'注水',camera:'wide'});
  demo.pause();
  assert.equal(calls.filter(x=>x[0]==='state').length,2);
});

test('start keeps a ready or still-loading WebGPU scene', async () => {
  const ready=fixture();
  ready.demo.applyServerState({phase:'acquire'},{active:true});await tick();
  assert.equal(ready.demo.prepareStart(),'webgpu');
  assert.equal(ready.calls.filter(x=>x[0]==='dispose').length,0);

  let resolve;
  const slow=fixture();
  slow.stage.ready=new Promise(r=>{resolve=r;});
  slow.demo.show('paper',{grams:18});await tick();
  assert.equal(slow.demo.prepareStart(),'webgpu');
  assert.equal(slow.calls.filter(x=>x[0]==='dispose').length,0);
  resolve();await tick();
  slow.demo.applyServerState({phase:'rinse'},{active:true});
  assert.equal(slow.calls.filter(x=>x[0]==='state').length,1);
});

test('inactive update after disposal does not restart GPU loading', async () => {
  let loads=0;
  const {demo}=fixture({loadStage:async()=>{loads++;throw Error('must remain stopped');}});
  demo.dispose();
  demo.applyServerState({}, {active:false});
  demo.show('dripper', {});
  await demo.play('dripper', {context:{}});
  await tick();
  assert.equal(loads,0);
});

test('mic hold, interruption and a spoken warning leave the physical paper action untouched', async () => {
  const {demo, calls, stage} = fixture({createAdapter:createImmersiveStageAdapter});
  for (const name of ['enterStage','setInteraction','clearInteraction','setHardBlocked','updateTelemetry']) {
    stage[name] = (...args) => { calls.push([name, ...args]); };
  }
  demo.applyServerState({phase:'paper'}, {active:true});
  await tick();
  assert.equal(calls.filter(row => row[0] === 'enterStage').at(-1)[1], 'place_paper');
  calls.length = 0;
  demo.applyPlayback({type:'start', kind:'guidance', key:'overflow', playbackId:'a'});
  demo.applyPlayback({type:'hold', held:true, playbackId:'a'});
  demo.applyPlayback({type:'end', reason:'interrupted', playbackId:'a'});
  assert.ok(calls.length > 0);
  assert.ok(calls.every(row => row[0] === 'speaking'));
});
