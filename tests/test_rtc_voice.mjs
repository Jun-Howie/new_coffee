import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {RTCVoice, RTCPreview, monitorMicrophone, RTC_PROTOCOL} from '../src/coffee_helper/static/rtc-voice.js';
import {completionTiming} from '../src/coffee_helper/static/brew-timing.js';
import {VoiceQA, voicePriority} from '../src/coffee_helper/static/voice-qa.js';
const deferred = () => {let resolve, reject; const promise = new Promise((a,b) => {resolve=a;reject=b;}); return {promise,resolve,reject};};
const tick = () => new Promise(resolve => setImmediate(resolve));
const config = {enabled:true,endpoint:'https://rtc.example.test',protocolId:RTC_PROTOCOL};
const sessionConfig = {mcp_servers:[{server_id:'coffee_vision',namespace:'coffee_vision',transport:'client',include_tools:['judge_brew_step']}]};
function rig({media, loader, connecting, request, recordInput, recordOutput, origin=()=> 'https://coffee.example.test', timeoutMs=100}={}) {
  const track={readyState:'live',stopped:0,stop(){this.stopped++;this.readyState='ended';}};
  const stream={getAudioTracks:()=>[track],getTracks:()=>[track]};
  const calls=[], views=[], events=new Map();let options,connectOptions,disconnected=0,mediaCalls=0;
  const client={on(name,fn){events.set(name,fn);return()=>events.delete(name);},
    async connect(value){connectOptions=value; await options.tokenProvider({signal:new AbortController().signal});return connecting?connecting.promise:{protocolId:RTC_PROTOCOL};},
    async disconnect(){disconnected++;},setInputMuted(value){calls.push(['inputMuted',value]);},setOutputMuted(value){calls.push(['outputMuted',value]);}};
  const rtc=new RTCVoice({recordInput,recordOutput,origin,now:()=>100000,timeoutMs,observationTimeoutMs:timeoutMs,render:value=>views.push(value),
    media:{getUserMedia(value){mediaCalls++;calls.push(['media',value]);return media?.promise??Promise.resolve(stream);}},
    loadSDK:()=>loader?.promise??Promise.resolve({createRealtimeClient(value){options=value;return client;}}),
    request:async(path,opts)=>{calls.push(['request',path,opts]);if(request)return request(path,opts);
      return path.endsWith('/token')?{client_secret:{value:'short-lived-test',expires_at:200}}:{tool:'judge_brew_step',status:'unknown',facts:{}};},
  });rtc.configure(config);
  return {rtc,track,stream,client,calls,views,events,get options(){return options;},get connectOptions(){return connectOptions;},get disconnected(){return disconnected;},get mediaCalls(){return mediaCalls;}};
}
const rpc=(method,params={},id=1)=>({server:'coffee_vision',data:{jsonrpc:'2.0',id,method,params}});
{
  const r=rig();const prepared=r.rtc.prepare();assert.equal(r.mediaCalls,1,'gesture starts media before SDK await');
  assert.equal(await r.rtc.start('session / id',sessionConfig,prepared),true);
  assert.equal(r.options.endpoint,config.endpoint);assert.equal(r.options.protocolId,RTC_PROTOCOL);assert.equal(r.options.transport,'webrtc');
  assert.equal(r.options.sessionProvider().sessionConfig,sessionConfig);
  assert.deepEqual(r.connectOptions,{audio:r.track,video:false});
  const call=r.calls.find(x=>x[0]==='request');assert.equal(call[1],'/api/live/session%20%2F%20id/rtc/token');assert.equal(call[2].json,undefined);assert.equal(call[2].body,undefined);
  const handle=(request,signal=new AbortController().signal)=>r.options.mcpHandler(request,{signal});
  assert.equal((await handle(rpc('initialize'))).result.protocolVersion,'2024-11-05');
  assert.equal(await handle({server:'coffee_vision',data:{jsonrpc:'2.0',method:'notifications/initialized'}}),null);
  assert.equal((await handle(rpc('tools/list'))).result.tools[0].name,'judge_brew_step');
  assert.equal((await handle({...rpc('tools/list'),server:'other'})).error.code,-32600);
  assert.equal((await handle(rpc('tools/call',{name:'shell'}))).error.code,-32602);
  const forged={...rpc('tools/call',{name:'judge_brew_step',arguments:{}}),target:{url:'https://forbidden.example'}};
  const result=await handle(forged);assert.equal(JSON.parse(result.result.content[0].text).tool,'judge_brew_step');
  assert.equal(r.calls.at(-1)[1],'/api/live/session%20%2F%20id/rtc/observation');assert.equal(r.calls.at(-1)[2].method,'GET');
  r.rtc.toggleMute();assert.equal(r.rtc.muted,true);r.rtc.toggleMute();assert.equal(r.rtc.muted,false);
  r.events.get('audioStart')();assert.equal(r.rtc.status,'speaking');
  r.rtc.pause();assert.equal(r.rtc.status,'paused');assert.ok(r.track.stopped);assert.ok(r.disconnected);assert.equal(r.events.size,0);
}
{
  const pending=deferred(),r=rig({media:pending});const p=r.rtc.start('old',sessionConfig);r.rtc.stop();pending.resolve(r.stream);
  assert.equal(await p,false);assert.ok(r.track.stopped);assert.equal(r.options,undefined);
}
{
  const pending=deferred(),r=rig({connecting:pending,timeoutMs:15});const p=r.rtc.start('slow',sessionConfig);await tick();
  assert.equal(await p,false);assert.equal(r.rtc.status,'failed');assert.ok(r.track.stopped);assert.ok(r.disconnected);
  pending.resolve({protocolId:RTC_PROTOCOL});await tick();assert.ok(r.disconnected>=2,'late connect is disconnected again');assert.equal(r.rtc.status,'failed');
}
{
  const r=rig({request:async()=>({client_secret:{value:'bad',expires_at:99}})});
  assert.equal(await r.rtc.start('expired',sessionConfig),false);assert.ok(r.track.stopped);assert.equal(r.rtc.status,'failed');
}
{
  const pending=deferred(),r=rig({request:async path=>path.endsWith('/token')?{client_secret:{value:'short',expires_at:200}}:pending.promise});
  await r.rtc.start('s',sessionConfig);const controller=new AbortController();
  const result=r.options.mcpHandler(rpc('tools/call',{name:'judge_brew_step'}),{signal:controller.signal});
  await tick();controller.abort();assert.equal((await result).error.code,-32603);
  const late=r.options.mcpHandler(rpc('tools/call',{name:'judge_brew_step'}),{signal:new AbortController().signal});
  r.rtc.stop();pending.resolve({secret:'must-not-be-returned'});assert.equal((await late).error.code,-32603);
}
{
  const r=rig();r.rtc.configure({...config,endpoint:'http://not-secure'});
  assert.equal(await r.rtc.start('s',sessionConfig),false);assert.equal(r.mediaCalls,0);
}
{
  const recorded=[],released=[];
  const r=rig({recordInput:track=>{recorded.push(['mic',track]);return()=>released.push('mic');},
    recordOutput:track=>{recorded.push(['tts',track]);return()=>released.push('tts');}});
  await r.rtc.start('record',sessionConfig);
  const output={stop(){throw Error('SDK-owned output must not be stopped by app');}};
  r.events.get('lipsyncTrack')({track:output});
  assert.deepEqual(recorded,[['mic',r.track],['tts',output]]);
  r.rtc.stop();assert.deepEqual(released,['mic','tts']);
}
{
  const r=rig({timeoutMs:10,request:async path=>path.endsWith('/token')?{client_secret:{value:'short',expires_at:200}}:new Promise(()=>{})});
  await r.rtc.start('bounded',sessionConfig);
  const result=await r.options.mcpHandler(rpc('tools/call',{name:'judge_brew_step'}),{signal:new AbortController().signal});
  assert.equal(result.error.code,-32603);r.rtc.stop();
}
{
  const r=rig({request:async path=>path.endsWith('/token')?{client_secret:{value:'short',expires_at:200}}:{facts:'x'.repeat(33000)}});
  await r.rtc.start('large',sessionConfig);
  assert.equal((await r.options.mcpHandler(rpc('tools/call',{name:'judge_brew_step'}),{signal:new AbortController().signal})).error.code,-32603);r.rtc.stop();
}
// Only the authenticated server configuration selects the SDK transport.
for (const transport of ['webrtc','websocket']) {
  const r=rig();r.rtc.configure({...config,transport});
  assert.equal(await r.rtc.start('transport',sessionConfig),true);
  assert.equal(r.options.transport,transport);
  assert.ok(r.options.codecOptions.assetBaseUrl.endsWith('/static/audio-codecs/'));
  assert.deepEqual(r.connectOptions,{audio:r.track,video:false});r.rtc.stop();
}
for (const transport of ['auto','ws','',null,7]) {
  const r=rig();r.rtc.configure({...config,transport});
  // An omitted field selects the default; explicit null is invalid.
  assert.equal(await r.rtc.start('invalid',sessionConfig),false);
  assert.equal(r.mediaCalls,0);
  r.rtc.stop();
}
{
  const pending=deferred(),r=rig({connecting:pending,timeoutMs:10});
  r.rtc.configure({...config,transport:'websocket'});
  assert.equal(await r.rtc.start('no-fallback',sessionConfig),false);
  assert.equal(r.options.transport,'websocket');assert.equal(r.mediaCalls,1);assert.equal(r.rtc.status,'failed');
  pending.resolve({protocolId:RTC_PROTOCOL});await tick();assert.equal(r.rtc.status,'failed');
}
// The relay is an explicit server flag for WMP2 only; all other endpoints stay direct.
for (const [transport,relay,expected] of [
  ['websocket',true,'https://coffee.example.test/api/live/id%20%2F%3F/rtc'],
  ['websocket',false,config.endpoint],['webrtc',true,config.endpoint],
  ['websocket','true',config.endpoint],
]) {
  const r=rig();r.rtc.configure({...config,transport,sameOriginRelay:relay});
  assert.equal(await r.rtc.start('id /?',sessionConfig),true);
  assert.equal(r.options.endpoint,expected);assert.equal(r.options.transport,transport);
  assert.deepEqual(r.connectOptions,{audio:r.track,video:false});
  assert.equal(r.calls.find(x=>x[0]==='request')[1],'/api/live/id%20%2F%3F/rtc/token');
  r.rtc.stop();assert.ok(r.track.stopped);assert.ok(r.disconnected);
}
{
  const r=rig({origin:()=> 'http://insecure.example'});r.rtc.configure({...config,transport:'websocket',sameOriginRelay:true});
  assert.equal(await r.rtc.start('relay',sessionConfig),false);
  await tick();assert.ok(r.track.stopped);assert.equal(r.options,undefined);
}
for (const host of ['127.0.0.1','localhost','[::1]']) {
  const origin=`http://${host}:18768`,r=rig({origin:()=>origin});
  r.rtc.configure({...config,transport:'websocket',sameOriginRelay:true});
  assert.equal(await r.rtc.start('local',sessionConfig),true);
  assert.equal(r.options.endpoint,origin+'/api/live/local/rtc');r.rtc.stop();
}
for (const host of ['localhost.evil.test','127.0.0.2']) {
  const r=rig({origin:()=>`http://${host}:18768`});r.rtc.configure({...config,transport:'websocket',sameOriginRelay:true});
  assert.equal(await r.rtc.start('local',sessionConfig),false);await tick();assert.ok(r.track.stopped);
}
// Actual app playback paths must remain closed while RTC owns a failed session.
{
 const elements=new Map();const element=id=>{if(!elements.has(id))elements.set(id,{dataset:{},setAttribute(){}});return elements.get(id);};
 const source=readFileSync(new URL('../src/coffee_helper/static/app.js',import.meta.url),'utf8');
 const code=source.replace(/^import .*;\n/gm,'').replace('const booted=boot();','const booted=Promise.resolve();').split('function button(label,handler)')[0];
 let fetches=0;const context=vm.createContext({createStageLiveView:()=>null,RTCVoice,RTCPreview,monitorMicrophone,completionTiming,VoiceQA,voicePriority,AbortController,setTimeout,setInterval,clearTimeout,clearInterval,queueMicrotask,console,
  performance:{now:()=>0},navigator:{},URLSearchParams,location:{search:'',protocol:'https:',host:'coffee.example'},
  HttpTransport:class {constructor(csrf){this.kind='http';this.csrf=csrf;}},SmartTransport:class {constructor(csrf){this.kind='smart';this.csrf=csrf;}},WebSocket:class {constructor(url){this.kind='ws';this.url=url;}},document:{getElementById:element,querySelectorAll:()=>[]},fetch:()=>{fetches++;}});
 vm.runInContext(code+`\nglobalThis.check=async()=>{active=true;sessionId='s';voiceTransport='rtc';rtc.status='failed';queue=[{event:{key:'welcome'}}];receiveSpeech({event:{key:'late'}});await playNext();return {queued:queue.length,legacyAvailable:voice.snapshot().available};};`,context);
 const result=await context.check();assert.equal(result.queued,0);assert.equal(result.legacyAvailable,false);assert.equal(fetches,0);
 assert.ok(source.includes("voice_transport:'rtc'"));assert.ok(source.includes('createLiveTransport()'));
 vm.runInContext(`globalThis.selectTransport=(mode,search)=>{voiceTransport=mode;identity={csrf:'test-csrf'};location.search=search;return createLiveTransport();};`,context);
 for(const search of ['', '?transport=ws']){const transport=context.selectTransport('rtc',search);assert.equal(transport.kind,'http');assert.equal(transport.csrf,'test-csrf');}
 assert.equal(context.selectTransport('legacy','').kind,'smart');
 assert.equal(context.selectTransport('legacy','?transport=ws').kind,'ws');
}
console.log('RTC voice: pin/config, audio-only, token validation, allowlisted MCP, stale/timeout/abort cleanup and exclusive playback passed');
