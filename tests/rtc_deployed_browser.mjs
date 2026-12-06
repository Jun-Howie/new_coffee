import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const [home, workspace, executable, audio] = process.argv.slice(2);
if ((!home || !workspace || !executable || !audio) && process.env.NODE_TEST_CONTEXT) {
  const { test } = await import('node:test');
  test('RTC deployed browser probe (manual CLI arguments required)', { skip: true }, () => {});
  process.exit(0);
}
assert.match(home, /^http:\/\/127\.0\.0\.1:\d+$/);
const require=createRequire(resolve(workspace,'package.json'));
const { chromium }=require('playwright');
const { decode }=require('@msgpack/msgpack');
const clip=Array.from(await readFile(audio));
const auth=JSON.parse(await new Promise(resolve=>{
  let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>resolve(input));
}));
const browser=await chromium.launch({executablePath:executable,headless:true,args:[
  '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required',
]});
const stats={ticketHttp:null,relays:0,monitoredPackets:0,toolCalls:0,toolResults:0,
  audioChunksAfterTool:0,playedToEnd:false,noLegacyVoice:true};
let started=false;
let responded=false;
try{
  const page=await browser.newPage({permissions:['camera','microphone']});
  await page.addInitScript(()=>{
    const get=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async settings=>{
      if (!settings.audio||settings.video) return get(settings);
      const context=new AudioContext();await context.resume();
      const input=context.createMediaStreamDestination();
      window.__voiceProbe={context,input};
      return input.stream;
    };
  });
  page.on('response',res=>{if(/\/rtc\/token$/.test(res.url()))stats.ticketHttp=res.status();});
  page.on('request',req=>{if(/\/api\/live\/[^/]+\/voice$/.test(req.url()))stats.noLegacyVoice=false;});
  page.on('websocket',socket=>{
    const url=new URL(socket.url());
    if(!/\/api\/live\/[0-9a-f]{32}\/rtc\/ws$/.test(url.pathname))return;
    if(url.host!==new URL(home).host) throw Error('Relay origin mismatch');
    stats.relays++;
    socket.on('framesent',event=>{
      if(typeof event.payload!=='string'){
        if(Buffer.from(event.payload).subarray(0,4).toString()==='WMP2')stats.monitoredPackets++;
        return;
      }
      try{
        const m=JSON.parse(event.payload);
        if(started&&m.type==='mcp'&&m.data?.data?.result?.content?.length){
          const observation=JSON.parse(m.data.data.result.content[0].text);
          if(typeof observation.phase==='string'&&Number.isInteger(observation.revision)) {
            stats.toolResults++;
            responded=true;
          }
        }
        if(responded&&m.type==='audio_status'&&m.status===2)stats.playedToEnd=true;
      }catch{}
    });
    socket.on('framereceived',event=>{
      try{
        const data=event.payload;
        const m=typeof data==='string'?JSON.parse(data):decode(data);
        if(started&&m.type==='mcp'&&m.data?.data?.method==='tools/call')stats.toolCalls++;
        const audio=m.type==='audio'?m:m.audio;
        if(responded&&audio?.data?.length)stats.audioChunksAfterTool++;
      }catch{}
    });
  });
  const until=async(check,ms)=>{
    const end=Date.now()+ms;
    while(Date.now()<end){if(check())return;await new Promise(resolve=>setTimeout(resolve,50));}
    throw Error('Acceptance condition timed out');
  };
  await page.goto(home+'/login');await page.locator('#username').fill(auth.username);
  await page.locator('#password').fill(auth.password);await page.locator('#loginButton').click();
  await page.waitForURL(home+'/');
  await page.locator('#start').click();
  await until(()=>stats.ticketHttp===200&&stats.monitoredPackets>8,22000);
  await new Promise(resolve=>setTimeout(resolve,2300));
  started=true;
  await page.evaluate(async fixture=>{
    const {context,input}=window.__voiceProbe;
    const audio=await context.decodeAudioData(new Uint8Array(fixture).buffer);
    const source=context.createBufferSource();
    source.buffer=audio;source.connect(input);source.start();
  },clip);
  await until(()=>stats.toolCalls>0&&stats.toolResults>0&&stats.audioChunksAfterTool>1&&stats.playedToEnd,33000);
  assert.equal(stats.relays,1);
  assert.ok(stats.noLegacyVoice);
  await page.locator('#stop').click();
} catch(error) {
  stats.error=error.name;
  process.exitCode=1;
} finally {
  console.log(JSON.stringify(stats));
  await browser.close();
}
