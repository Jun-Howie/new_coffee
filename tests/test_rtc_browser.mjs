import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [python, browserWorkspace, chrome] = process.argv.slice(2);
if (!python || !browserWorkspace || !chrome) {
  if (process.env.NODE_TEST_CONTEXT) {
    const { test } = await import('node:test');
    test('RTC Playwright browser harness (manual CLI arguments required)', { skip: true }, () => {});
    process.exit(0);
  }
  throw new Error('Usage: node tests/test_rtc_browser.mjs <python> <Playwright workspace> <Chrome executable>');
}
const require = createRequire(resolve(browserWorkspace, 'package.json'));
const { chromium } = require('playwright');
const { encode } = require('@msgpack/msgpack');
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const storage = await mkdtemp(join(tmpdir(), 'coffee-rtc-browser.'));
const protocolId = 'rt-261021-b573f6970e5d';
const wmp2 = process.env.RTC_TEST_TRANSPORT === 'websocket';
const endpoint = 'https://rtc-test.invalid';
const ticket = 'browser-test-short-ticket';
const processEnv = {
  ...process.env, PYTHONPATH: join(root, 'src'), COFFEE_ROOT: storage,
  COFFEE_RTC_ENDPOINT: endpoint, COFFEE_RTC_GATEWAY_URL: endpoint,
  COFFEE_RTC_API_KEY: 'browser-test-server-key', COFFEE_RTC_API_KEY_FILE: '',
  COFFEE_RTC_TRANSPORT: wmp2 ? 'websocket' : 'webrtc', COFFEE_LIVE_GUIDE: '1', COFFEE_ASR_URL: '',
};
const server = spawn(python, ['-u', '-c', [
  'from coffee_helper.config import ROOT',
  'from coffee_helper.auth import AuthStore',
  'AuthStore(ROOT).add_user("rtc-browser-probe","synthetic-login-password")',
  'import uvicorn',
  'uvicorn.run("coffee_helper.server:app",host="127.0.0.1",port=0)',
].join('\n')], {cwd:root, env:processEnv, stdio:['ignore', 'pipe', 'pipe']});
let serverLog = '';
let browser;
let page;
const signals=[];
const wsTrace=[];
let serverExited = false;
server.once('exit', () => { serverExited = true; });
try {
  const home = await new Promise((yes, no) => {
    const timer = setTimeout(() => no(new Error('Local app did not start: '+serverLog.slice(-1800))),15000);
    const monitor = data => {
      serverLog += data;
      const found = serverLog.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/);
      if (found) { clearTimeout(timer); yes(found[1]); }
    };
    server.stdout.on('data',monitor);server.stderr.on('data',monitor);
    server.once('error', error => { clearTimeout(timer); no(error); });
    server.once('exit', code => { clearTimeout(timer); no(new Error('Local app exited '+code+' '+serverLog.slice(-1800))); });
  });
  browser = await chromium.launch({executablePath:chrome, headless:true,args:[
    '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required',
  ]});
  const context = await browser.newContext({permissions:['camera','microphone']});
  page = await context.newPage();
  page.on('requestfailed', r=>signals.push([new URL(r.url()).pathname,r.failure()?.errorText]));
  page.on('response', r=>{ if(/\/rtc\/|\/offer|\/api\/live\/start|rtc-sdk|audio-codecs/.test(r.url())) signals.push([new URL(r.url()).pathname,r.status()]); });
  page.on('console', event=>{if(event.type()==='error')signals.push(['browser error',event.text().slice(0,160)]);});
  const uncaught = [];
  page.on('pageerror', error => uncaught.push(error.message));
  await page.addInitScript(forceCodecWorker => {
    if (forceCodecWorker) Object.defineProperty(globalThis,'AudioEncoder',{value:undefined,configurable:true});
    window.__rtcProbe = {tracks:[], audioStarted:0, audioStopped:0, received:[], packets:0};
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async settings => {
      const media = await get(settings);
      window.__rtcProbe.tracks.push(...media.getTracks());
      return media;
    };
    const start = AudioBufferSourceNode.prototype.start;
    const stop = AudioBufferSourceNode.prototype.stop;
    const audibleBuffers = new WeakSet();
    AudioBufferSourceNode.prototype.start = function(...args) {
      const channel = this.buffer?.getChannelData(0);
      if (channel?.some(value => Math.abs(value)>.001)) {
        audibleBuffers.add(this);
        window.__rtcProbe.audioStarted++;
      }
      return start.apply(this,args);
    };
    AudioBufferSourceNode.prototype.stop = function(...args) {
      if (audibleBuffers.has(this)) window.__rtcProbe.audioStopped++;
      return stop.apply(this,args);
    };
  },wmp2);
  let privateTokenRequests = 0;
  let legacyVoiceRequests = 0;
  let observationRequests = 0;
  let videoFrames = 0;
  let offered = 0;
  let wmp2MicPackets=0;
  let wsPeer;
  let wsReceived=[];
  page.on('request', request => {
    const url = new URL(request.url());
    if (/\/api\/live\/[^/]+\/voice$/.test(url.pathname)) legacyVoiceRequests++;
    if (/\/api\/live\/[^/]+\/rtc\/observation$/.test(url.pathname)) observationRequests++;
    if (/\/api\/live\/[^/]+\/push$/.test(url.pathname)) {
      try { videoFrames += request.postDataJSON().messages.filter(item => item.kind==='frame').length; }
      catch {}
    }
  });
  await page.route('**/api/live/*/rtc/token',async route => {
    assert.equal(route.request().method(),'POST');
    assert.match(route.request().headers()['x-csrf-token'],/^\S+$/);
    assert.ok(!route.request().postData());
    privateTokenRequests++;
    await route.fulfill({json:{client_secret:{value:ticket,expires_at:Math.floor(Date.now()/1000)+60}}});
  });
  const cors = {'access-control-allow-origin':home,'access-control-allow-headers':'authorization,content-type',
    'access-control-allow-methods':'POST, OPTIONS'};
  if (wmp2) await page.routeWebSocket(/^wss:\/\/rtc-test\.invalid\/ws\?token=/,socket => {
    assert.equal(new URL(socket.url()).searchParams.get('token'),ticket);
    wsPeer=socket;wsReceived=[];
    socket.onClose((code)=>wsTrace.push(['close',code]));
    socket.onMessage(raw=>{
      if(typeof raw!=='string') {
        if(wmp2MicPackets===0)wsTrace.push(['first mic packet']);
        assert.equal(Buffer.from(raw).subarray(0,4).toString(),'WMP2');wmp2MicPackets++;return;
      }
      const message=JSON.parse(raw);wsReceived.push(message);
      if(!['clock.sync','heartbeat.ping','heartbeat.pong'].includes(message.type))wsTrace.push([message.type,message.status]);
      if(message.type==='session.init'){
        assert.equal(message.protocol_id,protocolId);
        assert.equal(message.media_protocol,'wmp2');
        assert.equal(message.audio.codec,'opus');
        assert.ok(!message.video);
        assert.deepEqual(message.session_config.mcp_servers[0].include_tools,['judge_brew_step']);
        offered++;
        socket.send(JSON.stringify({type:'session.ready',session_id:'synthetic-peer',user_id:'synthetic-peer',protocol_id:protocolId,media_protocol:'wmp2'}));
      } else if(message.type==='heartbeat.ping'){
        socket.send(JSON.stringify({type:'heartbeat.pong',seq:message.seq,ts:message.ts}));
      } else if(message.type==='clock.sync'){
        const now=Date.now();socket.send(JSON.stringify({type:'clock.sync.ack',client_send_wall_ms:message.client_send_wall_ms,server_recv_wall_ms:now,server_send_wall_ms:now}));
      }
    });
  });
  else await page.route(endpoint+'/offer',async route => {
    const request = route.request();
    if(request.method()==='OPTIONS') { await route.fulfill({status:204,headers:cors});return; }
    assert.equal(request.headers().authorization,'Bearer '+ticket);
    const offer=request.postDataJSON();
    assert.equal(offer.protocol_id,protocolId);
    assert.match(offer.sdp,/^m=audio/m);
    assert.doesNotMatch(offer.sdp,/^m=video/m);
    const servers=offer.session_config.mcp_servers;
    assert.equal(servers.length,1);
    assert.equal(servers[0].server_id,'coffee_vision');
    assert.equal(servers[0].transport,'client');
    assert.deepEqual(servers[0].include_tools,['judge_brew_step']);
    assert.match(servers[0].target.url,/\/rtc\/observation$/);
    offered++;
    const answer = await page.evaluate(async ({sdp,type}) => {
      const probe=window.__rtcProbe;
      const peer=new RTCPeerConnection({iceServers:[]});
      probe.peer=peer;probe.received=[];
      peer.addEventListener('datachannel', event => {
        probe.channel=event.channel;
        event.channel.addEventListener('message',message => {
          if(typeof message.data==='string') probe.received.push(JSON.parse(message.data));
        });
      });
      await peer.setRemoteDescription({sdp,type});
      await peer.setLocalDescription(await peer.createAnswer());
      if(peer.iceGatheringState!=='complete'){
        await new Promise((done,reject) => {
          const timer=setTimeout(()=>reject(Error('Peer ICE timeout')),5000);
          peer.onicegatheringstatechange=()=>{if(peer.iceGatheringState==='complete'){clearTimeout(timer);done();}};
        });
      }
      return peer.localDescription.toJSON();
    },offer);
    await route.fulfill({headers:cors,json:{...answer,user_id:'synthetic-rtc-peer',protocol_id:protocolId}});
  });
  await page.goto(home+'/login');
  await page.locator('#username').fill('rtc-browser-probe');
  await page.locator('#password').fill('synthetic-login-password');
  await page.locator('#loginButton').click();
  await page.waitForURL(home+'/');
  await page.locator('#start').click();
  if(wmp2) await page.waitForFunction(()=>document.querySelector('#voiceBarista').dataset.status==='connected',null,{timeout:25000});
  else await page.waitForFunction(() => window.__rtcProbe.channel?.readyState==='open', null, {timeout:25000});
  await page.waitForFunction(() => window.__rtcProbe.tracks.filter(track=>track.kind==='audio').length===1);
  assert.equal(offered,1);
  assert.equal(privateTokenRequests,1);
  function rpc(id,method,params) {
    const message={type:'mcp',data:{server:'coffee_vision',data:{jsonrpc:'2.0',id,method,...(params?{params}:{})}}};
    if(wmp2){wsPeer.send(JSON.stringify(message));return;}
    return page.evaluate(value => window.__rtcProbe.channel.send(JSON.stringify(value)),message);
  }
  async function until(check,timeout=8000) {
    const deadline=Date.now()+timeout;
    while(Date.now()<deadline){const value=check();if(value)return value;await new Promise(resolve=>setTimeout(resolve,25));}
    throw new Error('Synthetic websocket event timed out');
  }
  async function response(id) {
    if(wmp2) return (await until(()=>wsReceived.find(msg=>msg.type==='mcp'&&msg.data.data.id===id))).data.data;
    await page.waitForFunction(key => window.__rtcProbe.received.some(msg=>msg.type==='mcp'&&msg.data.data.id===key),id);
    return page.evaluate(key=>window.__rtcProbe.received.find(msg=>msg.type==='mcp'&&msg.data.data.id===key).data.data,id);
  }
  await rpc(1,'tools/list');
  const list=await response(1);
  assert.deepEqual(list.result.tools.map(tool=>tool.name),['judge_brew_step']);
  await rpc(2,'tools/call',{name:'judge_brew_step',arguments:{}});
  const result=await response(2);
  const state=JSON.parse(result.result.content[0].text);
  assert.ok(['fresh','ok','unknown','stale'].includes(state.status));
  assert.equal(typeof state.phase,'string');
  assert.ok(!('image' in state) && !('raw' in state));
  assert.equal(observationRequests,1);
  await rpc(3,'tools/call',{name:'advance_step',arguments:{}});
  assert.ok((await response(3)).error);
  assert.equal(observationRequests,1);
  let packetsSent=0;
  async function sendAudio(message, binary=false) {
    if(binary)packetsSent++;
    if(wmp2){wsPeer.send(binary?Buffer.from(encode(message)):JSON.stringify(message));return;}
    const data=binary?Array.from(encode(message)):message;
    await page.evaluate(({data,binary}) => {
      const channel=window.__rtcProbe.channel;
      channel.send(binary?new Uint8Array(data):JSON.stringify(data));
      if(binary)window.__rtcProbe.packets++;
    },{data,binary});
  }
  const samples=24000;
  const pcm=new Uint8Array(samples*2);
  const values=new DataView(pcm.buffer);
  for(let i=0;i<samples;i++)values.setInt16(i*2,Math.round(Math.sin(i*2*Math.PI*440/24000)*1450),true);
  await sendAudio({type:'audio_config',format:'pcm',dtype:16,sample_rate:24000,channels:1,frame_duration_ms:80});
  await sendAudio({type:'audio',data:pcm,status:0,utterance_id:'synthetic-fragment-1',sample_rate:24000,sample_count:samples},true);
  await page.waitForFunction(()=>window.__rtcProbe.audioStarted>0);
  assert.equal(packetsSent,1,'Playback must be scheduled before any later fragment or terminal packet.');
  await sendAudio({type:'audio',data:pcm,status:1,utterance_id:'synthetic-fragment-1',sample_rate:24000,sample_count:samples},true);
  await sendAudio({type:'audio_control',action:2});
  await page.waitForFunction(()=>window.__rtcProbe.audioStopped>0);
  const endedBefore=wmp2?wsReceived.filter(item=>item.type==='audio_status'&&item.status===2).length:
    await page.evaluate(()=>window.__rtcProbe.received.filter(item=>item.type==='audio_status'&&item.status===2).length);
  await sendAudio({type:'audio',data:pcm,status:0,utterance_id:'synthetic-fragment-2',sample_rate:24000,sample_count:samples},true);
  await sendAudio({type:'audio',data:null,status:2,utterance_id:'synthetic-fragment-2'});
  if(wmp2){
    await until(()=>wsReceived.filter(item=>item.type==='audio_status'&&item.status===2).length>endedBefore);
    await until(()=>wmp2MicPackets>0);
    wsPeer.close();
  }else{
    await page.waitForFunction(previous=>window.__rtcProbe.received.filter(item=>item.type==='audio_status'&&item.status===2).length>previous,endedBefore);
    await page.evaluate(()=>window.__rtcProbe.peer.close());
  }
  await page.waitForFunction(()=>document.querySelector('#voiceMute').textContent==='重连语音');
  await page.waitForFunction(()=>window.__rtcProbe.tracks.find(track=>track.kind==='audio')?.readyState==='ended');
  await page.locator('#voiceMute').click();
  if(wmp2)await page.waitForFunction(()=>document.querySelector('#voiceBarista').dataset.status==='connected',null,{timeout:22000});
  else await page.waitForFunction(()=>window.__rtcProbe.channel?.readyState==='open',null,{timeout:22000});
  assert.equal(offered,2);
  assert.equal(privateTokenRequests,2);
  await page.locator('#stop').click();
  await page.waitForFunction(()=>window.__rtcProbe.tracks.every(track=>track.readyState==='ended'));
  if(!wmp2)await page.waitForFunction(()=>window.__rtcProbe.channel.readyState==='closed');
  assert.ok(videoFrames>0,'Camera frames must continue to reach the existing app transport.');
  assert.equal(legacyVoiceRequests,0,'The old HTTP voice path must stay idle in an RTC session.');
  assert.deepEqual(uncaught,[]);
  console.log(JSON.stringify({case:wmp2?'actual Web SDK + WMP2 synthetic gateway':'actual Web SDK + loopback WebRTC peers', microphoneTracks:1, wmp2MicPackets,
    cameraFrames:videoFrames, mcpReads:observationRequests, schedulerStartedBeforeEnd:true, completedAudioAcknowledged:true, reconnectedWithFreshTicket:true,
    interruptStoppedScheduledPcm:true, legacyVoiceRequests, tracksReleased:true}));
} catch (error) {
  const state=await page?.evaluate(()=>({voice:document.querySelector('#voiceStatus')?.textContent,
    notice:document.querySelector('#notice')?.textContent})).catch(()=>null);
  console.error(JSON.stringify({state,signals:signals.slice(-24),wsTrace:wsTrace.slice(-16),app:serverLog.slice(-1300)}));
  throw error;
} finally {
  await browser?.close();
  if(!serverExited) {
    server.kill('SIGTERM');
    await new Promise(done=>{server.once('exit',done);setTimeout(done,2000).unref();});
  }
  await rm(storage,{recursive:true,force:true});
}
