import assert from 'node:assert/strict';
import {RTCVoice,RTC_PROTOCOL} from '../src/coffee_helper/static/rtc-voice.js';

function rig(provider='openplatform') {
  let now=1000;
  const sent=[],receipts=[],captions=[];
  const state={session:'session',epoch:1,phase:'next_pour',phase_since:2,progress:null};
  const rtc=new RTCVoice({request:async()=>{},monotonic:()=>now,guidanceState:()=>state,
    onGuidance:r=>receipts.push(r),onCaption:r=>captions.push(r)});
  rtc.configure({enabled:true,endpoint:'https://example.test',protocolId:RTC_PROTOCOL,provider});
  const token={controller:new AbortController(),session:'session',connected:true,mediaReady:true,
    aiStatus:'就绪',readySince:0,inputAvailable:true,quietSince:0,unsubscribe:[],
    client:{sendRawMessage:r=>sent.push(r),sendPlatformText:r=>sent.push(r),
      getPlaybackSnapshot:()=>({output:{}})}};
  rtc.current=token;
  return {rtc,token,state,sent,receipts,captions,advance:()=>{now+=700;}};
}
{
  const r=rig();
  r.rtc.offerOpening('session','开始冲煮。');
  r.rtc.flushGuidance();
  assert.deepEqual(r.sent,[{type:'speak',kind:'text',data:'开始冲煮。'}]);
  assert.ok(!r.receipts.some(x=>x.stage==='completed'));
  r.rtc.remoteStatus(r.token,{aiStatus:'平台侧指令'});
  r.rtc.playbackEvent(r.token,'start',{playbackId:'a',generation:1});
  assert.equal(r.captions.at(-1).text,'开始冲煮。');
  const context=r.token.guidanceContext;
  context.audioEnded=true;context.audioEndedAt=1000;
  r.rtc.playbackEvent(r.token,'end',{playbackId:'a',generation:1,reason:'completed'});
  assert.ok(!r.receipts.some(x=>x.stage==='completed'));
  r.rtc.remoteStatus(r.token,{aiStatus:'就绪'});
  r.advance();r.rtc.flushGuidance();
  assert.ok(r.receipts.some(x=>x.stage==='completed'));
  r.rtc.offerOpening('session','开始冲煮。');
  r.rtc.flushGuidance();
  assert.equal(r.sent.length,1);
  r.rtc.stop();
}
{
  const r=rig('legacy');
  r.rtc.offerOpening('session','开始冲煮。');
  r.rtc.flushGuidance();
  assert.equal(typeof r.sent[0],'string');
  r.rtc.stop();
}
{
  const r=rig();
  const marker={id:'p',session:'session',epoch:1,phase:'next_pour',phase_since:2,label:'下一轮',fresh:true,
    instruction:'开始第三轮注水。',next_action:{key:'next_pour'}};
  r.state.progress=marker;
  r.rtc.request=async()=>({phase:'next_pour',epoch:1,revision:5,fresh:true,age_seconds:.1,
    observation:{flow:'no',surface:'low'},workflow:{progress:marker,pours:2,
      next_action:{key:'next_pour'},recipe:{bloom_seconds:20}}});
  r.rtc.offerProgress(marker);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(r.sent.length,1);
  assert.ok(r.sent[0].startsWith('[已核验的本轮冲煮快照]'));
  assert.ok(r.sent[0].includes('"surface":"low"'));
  assert.ok(r.sent[0].includes('"progress_id":"p"'));
  assert.ok(r.sent[0].includes('"phase_since":2'));
  assert.ok(!r.sent[0].includes('bloom_seconds'));
  assert.ok(!r.sent[0].includes('请先调用'));
  r.rtc.stop();
}
console.log('RTC opening actual playback and verified snapshot tests passed');
{
  const r=rig();
  r.rtc.offerOpening('session','开始冲煮。');
  r.rtc.flushGuidance();
  r.rtc.remoteStatus(r.token,{aiStatus:'平台侧指令'});
  r.rtc.playbackEvent(r.token,'start',{playbackId:'a',generation:1});
  r.rtc.playbackEvent(r.token,'end',{playbackId:'a',generation:1,reason:'interrupted'});
  assert.ok(r.receipts.some(x=>x.stage==='interrupted'));
  assert.ok(!r.receipts.some(x=>x.stage==='completed'));
  r.rtc.stop();
}
{
  const r=rig();
  const marker={id:'old',session:'session',epoch:1,phase:'next_pour',phase_since:2,label:'下一轮',fresh:true,
    instruction:'开始第三轮注水。',next_action:{key:'next_pour'}};
  r.state.progress=marker;
  let finish;
  r.rtc.request=()=>new Promise(resolve=>{finish=resolve;});
  r.rtc.offerProgress(marker);
  await new Promise(resolve=>setImmediate(resolve));
  r.state.phase='pouring';r.state.progress={...marker,id:'new',phase:'pouring'};
  finish({phase:'next_pour',epoch:1,fresh:true,workflow:{progress:marker}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(r.sent.length,0,'phase change during proof read cannot announce old state');
  r.rtc.stop();
}
{
  const r=rig();
  const marker={id:'same',session:'session',epoch:1,phase:'next_pour',phase_since:2,label:'下一轮',fresh:true,
    instruction:'开始第三轮注水。',revision:6,next_action:{key:'next_pour'}};
  r.state.progress=marker;
  const progress={...marker,stage:'queued',retryAt:0,attempts:0,firstOfferedAt:1000,
    proof:{token:r.token,instruction:marker.instruction,revision:5,snapshotText:'old',expires:2500}};
  r.rtc.progress=progress;
  r.rtc.progressRecords.set(marker.id,progress);
  let reads=0,finish;
  r.rtc.request=()=>{reads++;return new Promise(resolve=>{finish=resolve;});};
  r.rtc.flushGuidance();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,1,'newer same-step evidence requires a fresh proof');
  assert.equal(r.sent.length,0);
  finish({phase:'next_pour',epoch:1,revision:7,fresh:true,
    observation:{surface:'low'},workflow:{progress:marker}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(r.sent.length,1,'HTTP proof newer than pushed state is accepted');
  assert.ok(r.sent[0].includes('"revision":7'));
  assert.ok(r.sent[0].includes('不朗读字段'));
  assert.ok(!r.sent[0].includes('"remaining_seconds"'));
  r.rtc.stop();
}
