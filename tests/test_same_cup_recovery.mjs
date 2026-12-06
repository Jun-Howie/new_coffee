import assert from 'node:assert/strict';
import {HttpTransport} from '../src/coffee_helper/static/http-transport.js';
import {RTCVoice} from '../src/coffee_helper/static/rtc-voice.js';

const originalTimeout=globalThis.setTimeout;
globalThis.setTimeout=(fn,ms,...args)=>originalTimeout(fn,ms===1000?0:ms,...args);
try {
  const transport=new HttpTransport('csrf');
  await new Promise(resolve=>queueMicrotask(resolve));
  transport.id='same-cup';
  transport.queue=[{kind:'frame',value:'stale'}, {kind:'text',value:{type:'clock',t:50}}];
  const states=[],calls=[];
  transport.onconnectionstate=e=>states.push(e.state);
  let failures=2;
  transport.request=async(path,options)=>{
    calls.push({path,body:options.body});
    if(failures-->0)throw Error('offline');
    return {ok:true};
  };
  const payload={method:'POST',body:'{"sequence":7}'};
  await transport.recoverableRequest('/api/live/same-cup/push',payload);
  assert.equal(transport.id,'same-cup');
  assert.equal(transport.sequence,0);
  assert.deepEqual(states,['reconnecting','connected']);
  assert.equal(new Set(calls.map(c=>c.path)).size,1);
  assert.equal(new Set(calls.map(c=>c.body)).size,1);
  assert.deepEqual(transport.queue,[{kind:'text',value:{type:'clock',t:50}}]);
  transport.request=async()=>{throw Object.assign(Error('expired'),{status:404});};
  await assert.rejects(transport.recoverableRequest('/api/live/same-cup/poll'),{status:404});

  const rtc=new RTCVoice({request:()=>{},available:()=>true});
  rtc.session={id:'same-cup',config:{test:true},opening:'hello'};
  rtc.muted=true;
  rtc.pause();
  assert.equal(rtc.status,'paused');
  assert.equal(rtc.muted,true);
  let starts=0,resolve;
  rtc.prepare=()=>({test:true});
  rtc.start=(id,config,prepared,opening)=>{
    starts++;
    assert.equal(id,'same-cup');
    assert.equal(opening,'hello');
    assert.equal(rtc.muted,true);
    return new Promise(r=>resolve=r);
  };
  const first=rtc.resume(),second=rtc.resume();
  assert.equal(first,second);
  assert.equal(starts,1);
  resolve(true);await first;
  rtc.stop();
  assert.equal(await rtc.resume(),false);
  console.log('Same-cup retry, exact sequence replay, stale frame removal, terminal auth, mute and single RTC resume passed.');
} finally {globalThis.setTimeout=originalTimeout;}

// A lost image upload retries only controls; fatal endpoints are never retried.
{
  const transport=new HttpTransport('csrf');
  await new Promise(resolve=>queueMicrotask(resolve));
  transport.id='same-cup';
  transport.queue=[{kind:'frame',value:'image-bytes',frame_id:'old'}, {kind:'text',value:{type:'clock',t:20}}];
  const payloads=[];
  transport.request=async(path,options)=>{
    payloads.push(JSON.parse(options.body));
    if(payloads.length===1)throw Error('offline');
    return {ok:true};
  };
  const timeout=globalThis.setTimeout;
  globalThis.setTimeout=(fn,ms,...args)=>timeout(fn,ms===1000?0:ms,...args);
  try {await transport.pump();} finally {globalThis.setTimeout=timeout;}
  assert.equal(payloads.length,2);
  assert.equal(payloads[0].sequence,payloads[1].sequence);
  assert.deepEqual(payloads[1].messages,[{kind:'text',value:{type:'clock',t:20}}]);
  transport.queue=[{kind:'text',value:{type:'clock',t:21}}];
  let requests=0,failed;
  transport.request=async()=>{requests++;throw Object.assign(Error('gone'),{status:404});};
  transport.fail=error=>{failed=error;};
  await transport.pump();
  assert.equal(requests,1);
  assert.equal(failed.status,404);
}
{
 const transport=new HttpTransport('csrf');
 await new Promise(resolve=>queueMicrotask(resolve));
 transport.id='same-cup';transport.queue=[{kind:'frame',value:'old-image',frame_id:'old'}];
 let calls=0,ack;
 transport.request=async()=>{calls++;throw Error('offline');};
 transport.onmessage=event=>{ack=JSON.parse(event.data);};
 await transport.pump();
 assert.equal(calls,1);
 assert.equal(ack.type,'frame.ack');
}
{
 const clock=globalThis.performance, timer=globalThis.setTimeout;
 let now=0,calls=0;
 globalThis.performance={now:()=>now};
 globalThis.setTimeout=(fn,ms,...args)=>timer(fn,ms===1000?0:ms,...args);
 try {
  const transport=new HttpTransport('csrf');
  await new Promise(resolve=>queueMicrotask(resolve));
  transport.id='same-cup';
  transport.request=async()=>{calls++;now+=31000;throw Error('still offline');};
  await assert.rejects(transport.recoverableRequest('/api/live/same-cup/poll'),/still offline/);
  assert.equal(calls,2);
 }finally{globalThis.performance=clock;globalThis.setTimeout=timer;}
}
{
 let recovery=0;
 const rtc=new RTCVoice({request:()=>{},available:()=>true,onRecovery:()=>recovery++});
 rtc.session={id:'cup',config:{},opening:'hello'};
 const attach=()=>{
   const token={connected:true,controller:new AbortController(),unsubscribe:[]};
   rtc.current=token;
   return token;
 };
 rtc.muted=true;
 rtc.closed(attach(),{code:1006,byUser:false,recoverable:true,recoveryAction:'retry_connection'});
 assert.equal(rtc.status,'paused');
 assert.equal(rtc.muted,true);
 assert.equal(recovery,1);
 assert.equal(rtc.session.id,'cup');
 rtc.closed(attach(),{code:1012,byUser:false});
 assert.equal(recovery,2);
 rtc.closed(attach(),{code:1006,byUser:false});
 assert.equal(rtc.status,'failed');
 assert.equal(recovery,2);
 for(const code of [1000,1001,1008,4401,4400,4500]){
   rtc.recoveryAttempts=0;
   rtc.closed(attach(),{code,byUser:false,recoverable:true,recoveryAction:'retry_connection'});
   assert.equal(rtc.status,'failed');
 }
 rtc.recoveryAttempts=0;
 const late=attach();
 rtc.stop();
 rtc.closed(late,{code:1006});
 assert.equal(rtc.status,'idle');
 assert.equal(recovery,2);
}
{
 const timer=globalThis.setTimeout;
 globalThis.setTimeout=(fn,ms,...args)=>timer(fn,ms===1000?0:ms,...args);
 try {
  let calls=0;
  const rtc=new RTCVoice({request:async(path,options)=>{
    assert.equal(path,'/api/live/same-cup/rtc/token');
    assert.equal(options.method,'POST');
    if(++calls<3)throw Object.assign(Error('closing old relay'),{status:409});
    return {client_secret:{value:'ephemeral',expires_at:Math.floor(Date.now()/1000)+120}};
  }});
  const token={controller:new AbortController(),session:'same-cup',resuming:true};
  rtc.current=token;
  assert.equal(await rtc.token(token), 'ephemeral');
  assert.equal(calls,3);
  token.resuming=false;calls=0;
  await assert.rejects(rtc.token(token),{status:409});
  assert.equal(calls,1);
  token.resuming=true;calls=0;
  rtc.request=async()=>{calls++;throw Object.assign(Error('auth'),{status:401});};
  await assert.rejects(rtc.token(token),{status:401});
  assert.equal(calls,1);
  calls=0;
  rtc.request=async()=>{calls++;throw Object.assign(Error('busy'),{status:409});};
  await assert.rejects(rtc.token(token),{status:409});
  assert.equal(calls,7);
 } finally {globalThis.setTimeout=timer;}
}
{
 const timer=globalThis.setTimeout;
 globalThis.setTimeout=(fn,ms,...args)=>timer(fn,ms===1000?0:ms,...args);
 try {
  let calls=0;
  const rtc=new RTCVoice({request:async()=>{
    if(++calls===1)throw Object.assign(Error('gateway unavailable'),{status:502});
    return {client_secret:{value:'ephemeral',expires_at:Math.floor(Date.now()/1000)+120}};
  }});
  const token={controller:new AbortController(),session:'same-cup',resuming:true};
  rtc.current=token;
  assert.equal(await rtc.token(token),'ephemeral');
  assert.equal(calls,2);
  calls=0;token.resuming=false;
  await assert.rejects(rtc.token(token),{status:502});
  assert.equal(calls,1);
  calls=0;token.resuming=true;
  rtc.request=async()=>{calls++;throw Object.assign(Error('gateway'),{status:502});};
  await assert.rejects(rtc.token(token),{status:502});
  assert.equal(calls,3);
 } finally {globalThis.setTimeout=timer;}
}
// RTC throttling has one retry, honors server delay, and fits the outer deadline.
{
 const originalTimer=globalThis.setTimeout;
 const delays=[];
 globalThis.setTimeout=(fn,ms,...args)=>{
   if(ms<20000){delays.push(ms);return originalTimer(fn,0,...args);}
   return originalTimer(fn,ms,...args);
 };
 try {
   let calls=0,delay=12000;
   const rtc=new RTCVoice({request:async()=>{
     if(++calls===1)throw Object.assign(Error('rate limited'),{status:429,retryAfterMs:delay});
     return {client_secret:{value:'ephemeral',expires_at:Math.floor(Date.now()/1000)+120}};
   }});
   const token={controller:new AbortController(),session:'same-cup',resuming:true};
   rtc.current=token;
   assert.equal(await rtc.token(token),'ephemeral');
   assert.equal(calls,2);
   assert.ok(delays.includes(12000));
   calls=0;delay=30000;
   await assert.rejects(rtc.token(token),{status:429});
   assert.equal(calls,1);
   assert.ok(!delays.includes(30000));
   calls=0;token.resuming=false;delay=1000;
   await assert.rejects(rtc.token(token),{status:429});
   assert.equal(calls,1);
   calls=0;token.resuming=true;
   rtc.request=async()=>{calls++;throw Object.assign(Error('rate limit'),{status:429});};
   await assert.rejects(rtc.token(token),{status:429});
   assert.equal(calls,2);
   assert.ok(delays.includes(5000));
 } finally {globalThis.setTimeout=originalTimer;}
}
{
 let calls=0;
 const rtc=new RTCVoice({request:async()=>{
   calls++;
   queueMicrotask(()=>token.controller.abort());
   throw Object.assign(Error('limited'),{status:429,retryAfterMs:5000});
 }});
 const token={controller:new AbortController(),session:'same-cup',resuming:true};
 rtc.current=token;
 await assert.rejects(rtc.token(token));
 assert.equal(calls,1);
}
