import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const [home, SDKWorkspace, chrome, remoteStage, speech] = process.argv.slice(2);
if ((!home || !SDKWorkspace || !chrome || !remoteStage || !speech) && process.env.NODE_TEST_CONTEXT) {
  const { test } = await import('node:test');
  test('RTC live browser probe (manual CLI arguments required)', { skip: true }, () => {});
  process.exit(0);
}
assert.match(remoteStage, /^\/workspace\/coffee-helper-voice-qa-20261119\/var\/deploy225\/releases\/rtc\.[a-zA-Z0-9]+$/);
assert.match(home, /^http:\/\/127\.0\.0\.1:\d+$/);
const require = createRequire(resolve(SDKWorkspace,'package.json'));
const { chromium } = require('playwright');
const { decode } = require('@msgpack/msgpack');
const fixture = Array.from(await readFile(speech));
const browser = await chromium.launch({executablePath:chrome,headless:true,args:[
  '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required',
]});
const stats={ticketHttp:null,wsConnections:0,mediaSent:0,toolLists:0,toolCalls:0,
  freshToolResults:0,replyAudioChunks:0,replyAudioAck:false,noLegacyVoice:true};
let child;
let starting;
let voiced=false;
let receivedFresh=false;
try {
  const page=await browser.newPage({permissions:['camera','microphone']});
  await page.addInitScript(()=>{
    const get=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async config=>{
      if (!config.audio||config.video) return get(config);
      const ctx=new AudioContext();
      await ctx.resume();
      const destination=ctx.createMediaStreamDestination();
      window.__syntheticMic={ctx,destination};
      return destination.stream;
    };
  });
  page.on('response', async res=>{
    if (/\/rtc\/token$/.test(res.url())) stats.ticketHttp=res.status();
    if (/\/api\/live\/start$/.test(res.url())&&res.ok()) starting=await res.json();
  });
  page.on('request',req=>{if(/\/api\/live\/[^/]+\/voice$/.test(req.url()))stats.noLegacyVoice=false;});
  await page.route('**/api/live/*/push',async route=>{
    const payload=route.request().postDataJSON();
    payload.messages=payload.messages.filter(item=>item.kind==='text');
    if(payload.messages.length===0)payload.messages=[{kind:'text',value:{type:'ping'}}];
    await route.continue({postData:JSON.stringify(payload)});
  });
  await page.routeWebSocket(/^wss:\/\/ai-test-rtc\.ringgee\.com\/ws\?token=/,socket=>{
    const ticket=new URL(socket.url()).searchParams.get('token');
    assert.ok(ticket&&!/^sk[-_]/i.test(ticket));
    stats.wsConnections++;
    child=spawn('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','pro6000d-225',
       '/workspace/coffee-helper-voice-qa-20261119/.venv/bin/python -u '+remoteStage+'/candidate/tests/rtc_test_relay.py'],
       {stdio:['pipe','pipe','ignore']});
    child.stdin.on('error',()=>{});
    child.stdin.write(JSON.stringify({ticket})+'\n');
    socket.onMessage(data=>{
      if(typeof data==='string'){
        const message=JSON.parse(data);
        if(message.type==='mcp'){
          const result=message.data?.data?.result;
          if(Array.isArray(result?.content)){
            const observation=JSON.parse(result.content[0].text);
            if(observation.fresh&&observation.observation?.objects?.dripper==='present') {
              stats.freshToolResults++;receivedFresh=true;
            }
          }
        }
        if (receivedFresh && message.type==='audio_status' && message.status===2)stats.replyAudioAck=true;
        child.stdin.write(JSON.stringify({text:data})+'\n');
      } else {
        stats.mediaSent++;
        child.stdin.write(JSON.stringify({binary:Buffer.from(data).toString('base64')})+'\n');
      }
    });
    socket.onClose(()=>child?.stdin.end());
    createInterface({input:child.stdout}).on('line',line=>{
      const wire=JSON.parse(line);
      if(wire.error){stats.relayError=wire.error;socket.close();return;}
      const data=wire.binary?Buffer.from(wire.binary,'base64'):wire.text;
      const message=typeof data==='string'?JSON.parse(data):decode(data);
      if(message.type==='mcp'){
        const method=message.data?.data?.method;
        if(method==='tools/list')stats.toolLists++;
        if(method==='tools/call'&&voiced)stats.toolCalls++;
      }
      const audio=message.type==='audio'?message:message.audio;
      if(receivedFresh&&audio?.data?.length)stats.replyAudioChunks++;
      socket.send(data);
    });
  });
  const until=async(check,ms=24000)=>{
    const end=Date.now()+ms;
    while(Date.now()<end){if(check())return;await new Promise(resolve=>setTimeout(resolve,50));}
    throw Error('Timed out waiting for acceptance condition');
  };
  await page.goto(home+'/login');
  await page.locator('#username').fill('rtc-isolated-probe');
  await page.locator('#password').fill('synthetic-voice-test-password');
  await page.locator('#loginButton').click();
  await page.waitForURL(home+'/');
  await page.locator('#start').click();
  await until(()=>starting&&stats.mediaSent>10);
  await new Promise(resolve=>setTimeout(resolve,2300));
  await page.evaluate(async session=>{
    const auth=await fetch('/api/auth/me').then(r=>r.json());
    const res=await fetch('/api/live/'+session+'/fixture-observation',{method:'POST',headers:{'X-CSRF-Token':auth.csrf}});
    if(!res.ok)throw Error('Failed to seed synthetic observation');
  },starting.session);
  voiced=true;
  await page.evaluate(async fixture=>{
    const {ctx,destination}=window.__syntheticMic;
    const raw=new Uint8Array(fixture);
    const audio=await ctx.decodeAudioData(raw.buffer);
    const source=ctx.createBufferSource();
    source.buffer=audio;source.connect(destination);source.start();
  },fixture);
  await until(()=>stats.freshToolResults>0&&stats.replyAudioChunks>1,30000);
  await page.locator('#stop').click();
  assert.ok(stats.noLegacyVoice);
} catch (error) {
  stats.error=error.name;
  process.exitCode=1;
} finally {
  console.log(JSON.stringify(stats));
  await browser.close();
  child?.stdin.end();
  child?.kill();
}
