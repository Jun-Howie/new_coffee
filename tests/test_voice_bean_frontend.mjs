import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source=await readFile(new URL('../src/coffee_helper/static/app.js',import.meta.url),'utf8');
const main=source.slice(source.indexOf('async function prepareBrewSource('),source.indexOf('\nfunction handle(m){'));
const render=source.slice(source.indexOf('function renderBeanSelection()'),source.indexOf('async function loadBeans()'));
const sourceTime=source.slice(source.indexOf('function sourceTime()'),source.indexOf('function discardProactive()'));

function fixture({bean=null,rtcEnabled=true,selectionEnabled=true,delayCamera=false,delayAudio=false}={}){
  const calls={rtc:0,transport:0,closed:0,camera:0,workers:0,stoppedTracks:0,messages:[],intervals:[],notices:[]};
  const buttons=['yunnan_catimor','ethiopia_74110'].map(beanId=>({dataset:{beanId},attributes:{},setAttribute(key,value){this.attributes[key]=value;},getAttribute(key){return this.attributes[key];},getBoundingClientRect(){return {width:220,height:120};},disabled:false,focus(){}}));
  const elements=new Map();
  const element=id=>{
    if(!elements.has(id))elements.set(id,{textContent:'',style:{},hidden:false,checked:false,disabled:false,value:id==='source'?'camera':'3',files:[],querySelectorAll:()=>buttons,querySelector:()=>buttons[0],replaceChildren(){},scrollIntoView(){}});
    return elements.get(id);
  };
  let resolveCamera;
  const audioResolvers=[];
  const track={stop(){calls.stoppedTracks++;}};
  const stream={getTracks:()=>[track]};
  const context=vm.createContext({deferAudio:()=>delayAudio?new Promise(resolve=>audioResolvers.push(resolve)):Promise.resolve(),console,URL,Uint8Array,JSON,Promise,WebSocket:{OPEN:1},queueMicrotask,performance:{now:()=>12000},document:{hidden:false,querySelectorAll:()=>[]},window:{VideoFrame:class{}},VideoFrame:class{},Worker:class {constructor(){calls.workers++;}postMessage(){}},setTimeout,clearTimeout,setInterval:fn=>{calls.intervals.push(fn);return calls.intervals.length;},clearInterval(){},navigator:{mediaDevices:{getUserMedia:async()=>{calls.camera++;return delayCamera?await new Promise(r=>{resolveCamera=()=>r(stream);}):stream;}}},$:element,calls});
  vm.runInContext(`
    let selectedBeanId=${JSON.stringify(bean)},beanSelectedAt=null,brewTimingSent=false,completedBrewTiming=null;
    let beanSelectionRevision=0,beanChangeAllowed=false,authoritativeBean=null,lastBeanCardReceipt=null;
    let choosingBean=false,beanActivation=null,experienceStartedAt=null,experienceReady=null,lateRecordingReleases=[];
    let stageLive=null,guidePreview=false,active=false,starting=false,stopping=null,uploading=false,deleting=false,identity={csrf:'csrf',username:'u'},generation=0;
    let voiceTransport='legacy',rtcSettings={enabled:${rtcEnabled},voiceBeanSelection:${selectionEnabled}},rtcPrepared=null,legacyVoiceConfig={},sourceKind,ws,stream,objectURL;
    let recording=null,library=null,pending=0,lastCapture=-1,startAt=0,currentState={},connectionInterrupted=false,lastStateReceived=0;
    let heard=new Set(),displayed=new Set(),latestRoi=null,lastClockSent=-1,framePending=null,latestPreview=null,latestOverview=null,lastOverviewSent=-100,overviewRequested=false,sessionId=null;
    let rtcResumeClock=null,worker,callback,clockTimer,queue=[],lastHeartbeat=0,speechCatalog={},audioContext={},audioDestination={stream:{}},rtcOutputOwner=null;
    const booted=Promise.resolve(),location={protocol:'http:',replace(){}},guide={update(){}};
    const video={currentTime:0,readyState:2,async play(){},pause(){},requestVideoFrameCallback(){return 1;},cancelVideoFrameCallback(){}};
    const voice={stop(){},configure(){},setHidden(){},start(){},sync(){}};
    const rtc={current:{stream:{getAudioTracks:()=>[]}},prepare(){return {};},start(){calls.rtc++;return Promise.resolve(true);},stop(){},pause(){},resume(){return Promise.resolve(true);}};
    function rtcOwnsAudio(){return voiceTransport==='rtc';}
    function notice(value){calls.notices.push(value);}
    function send(value){calls.messages.push(value);}
    const crypto={randomUUID:()=>"page-switch-1"};
    async function prepareAudio(){await deferAudio();}
    async function refreshRecordings(){}
    function renderProgress(){}
    function localTimers(){}
    function flushFrames(){}
    function packet(){}
    function drawRoi(){}
    function haltPlaying(){}
    function playNext(){}
    function appendEvent(){}
    function receiveSpeech(){}
    function recordRTCTrack(){}
    async function waitForStartupAudio(){return {};}
    async function stop(){generation++;active=false;starting=false;choosingBean=false;}
    function createLiveTransport(){
      calls.transport++;
      const channel={readyState:1,close(){calls.closed++;this.readyState=3;},send(data){
        const value=JSON.parse(data);calls.messages.push(value);
        if(value.type==='start')queueMicrotask(()=>channel.onmessage({data:JSON.stringify({type:'ready',session:'same-session',epoch:1,transport:'https_poll',voice_transport:'rtc',choosing_bean:!!value.experience,rtc:{sessionConfig:{},opening:'今天想喝什么咖啡啊？'}})}));
      }};
      queueMicrotask(()=>channel.onopen());return channel;
    }
    function handle(){}
  `,context);
  vm.runInContext(render+sourceTime+main,context);
  return {context,calls,element,resolveCamera:()=>resolveCamera(),resolveAudio:index=>audioResolvers[index]()};
}

{
  const f=fixture();
  vm.runInContext('stageLive={ready:()=>true,render(){}}',f.context);
  await vm.runInContext('start()',f.context);
  assert.equal(f.calls.messages.find(row=>row.type==='start').stage_live,true);
}

{
  const f=fixture();
  await Promise.all([vm.runInContext('start()',f.context),vm.runInContext('start()',f.context)]);
  assert.equal(f.calls.rtc,1);
  assert.equal(f.calls.transport,1);
  assert.equal(f.calls.camera,0);
  assert.equal(f.calls.workers,0);
  assert.equal(f.calls.messages[0].experience,true);
  assert.equal(vm.runInContext('sourceTime()',f.context),0);
  f.calls.intervals[0]();
  assert.equal(f.calls.messages.at(-1).type,'ping');
  vm.runInContext(`acceptExperienceBean({id:'yunnan_catimor',name:'云南'});acceptExperienceBean({id:'yunnan_catimor',name:'云南'});`,f.context);
  await vm.runInContext('beanActivation',f.context);
  assert.equal(f.calls.rtc,1);
  assert.equal(f.calls.transport,1);
  assert.equal(f.calls.camera,1);
  assert.equal(f.calls.workers,1);
  assert.equal(vm.runInContext('choosingBean',f.context),false);
  assert.equal(vm.runInContext('selectedBeanId',f.context),'yunnan_catimor');
  assert.ok(f.calls.messages.some(m=>m.type==='clock')); 
  assert.equal(f.element('start').textContent,'开始体验');
}
{
  const f=fixture({delayCamera:true});
  await vm.runInContext('start()',f.context);
  vm.runInContext(`acceptExperienceBean({id:'yunnan_catimor',name:'云南'});`,f.context);
  const pending=vm.runInContext('beanActivation',f.context);
  assert.equal(f.element('beanSelection').textContent,'已选 云南');
  const cards=f.element('beanOptions').querySelectorAll();
  assert.equal(cards[0].attributes['aria-pressed'],'true','initial mark must be rendered before camera resolves');
  assert.equal(cards[1].attributes['aria-pressed'],'false');
  assert.ok(cards.every(button=>button.disabled),'pending media activation prevents concurrent selection');
  assert.equal(f.calls.workers,0,'camera promise is still unresolved during selected-card check');
  const initialReceipts=f.calls.messages.filter(row=>row.type==='bean_card_rendered');
  assert.equal(initialReceipts.length,1);
  assert.deepEqual(JSON.parse(JSON.stringify(initialReceipts[0])),{type:'bean_card_rendered',bean_id:'yunnan_catimor',revision:0,checked:true,selected_count:1,label:'已选 云南',visible:true});
  vm.runInContext('renderBeanSelection();renderBeanSelection();',f.context);
  assert.equal(f.calls.messages.filter(row=>row.type==='bean_card_rendered').length,1);

  await vm.runInContext('stop()',f.context);
  f.resolveCamera();await pending;
  assert.equal(f.calls.stoppedTracks,1);
  assert.equal(f.calls.workers,0);
  assert.equal(f.calls.rtc,1);
}
{
  const f=fixture({rtcEnabled:false});
  await vm.runInContext('start()',f.context);
  assert.equal(f.calls.rtc,0);assert.equal(f.calls.transport,0);assert.equal(f.calls.camera,0);
}
{
  const f=fixture({selectionEnabled:false});
  await vm.runInContext('start()',f.context);
  assert.equal(f.calls.transport,0);assert.equal(f.calls.camera,0);
}
{
  const f=fixture({bean:'yunnan_catimor'});
  await vm.runInContext('start()',f.context);
  assert.equal(f.calls.rtc,1);assert.equal(f.calls.transport,1);assert.equal(f.calls.camera,1);
  assert.equal(f.calls.messages[0].experience,undefined);
}
{
  const f=fixture({delayAudio:true});
  const old=vm.runInContext('start()',f.context);
  await new Promise(resolve=>setImmediate(resolve));
  await vm.runInContext('stop()',f.context);
  const current=vm.runInContext('start()',f.context);
  await new Promise(resolve=>setImmediate(resolve));
  f.resolveAudio(0);await old;
  assert.equal(f.calls.transport,0);
  assert.equal(f.calls.closed,0);
  assert.equal(f.calls.rtc,0);
  assert.equal(vm.runInContext('starting',f.context),true);
  assert.equal(f.element('start').disabled,true);
  f.resolveAudio(1);await current;
  assert.equal(f.calls.transport,1);
  assert.equal(f.calls.closed,0);
  assert.equal(f.calls.rtc,1);
  assert.equal(vm.runInContext('choosingBean',f.context),true);
}
{
  const f=fixture();
  await vm.runInContext('start()',f.context);
  vm.runInContext(`acceptExperienceBean({id:'yunnan_catimor',name:'云南'},{bean_selection_revision:0});`,f.context);
  await vm.runInContext('beanActivation',f.context);
  const before=vm.runInContext('({startAt,beanSelectedAt,epoch,sessionId,generation})',f.context);
  const callback=source.slice(source.indexOf('    button.onclick=()=>{')+25,source.indexOf('    };',source.indexOf('    button.onclick=()=>{')));
  f.context.bean={id:'ethiopia_74110',name:'埃塞'};
  vm.runInContext('beanChangeAllowed=true;',f.context);
  vm.runInContext('(function(){'+callback+'})()',f.context);
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.messages.at(-1))),{type:'choose_bean',bean_id:'ethiopia_74110',expected_revision:0,request_id:'page-switch-1'});
  assert.equal(vm.runInContext('selectedBeanId',f.context),'yunnan_catimor','a click waits for authoritative commit');
  vm.runInContext(`beanChangeAllowed=true;acceptExperienceBean({id:'ethiopia_74110',name:'埃塞'},{bean_selection_revision:1});`,f.context);
  assert.equal(vm.runInContext('selectedBeanId',f.context),'ethiopia_74110');
  assert.equal(f.element('beanSelection').textContent,'已选 埃塞');
  const cards=f.element('beanOptions').querySelectorAll();
  assert.equal(cards[0].attributes['aria-pressed'],'false');
  assert.equal(cards[1].attributes['aria-pressed'],'true');
  assert.equal(cards[1].disabled,false);
  const receipts=f.calls.messages.filter(row=>row.type==='bean_card_rendered');
  assert.equal(receipts.length,2);
  assert.equal(receipts[1].revision,1);
  assert.equal(receipts[1].bean_id,'ethiopia_74110');
  cards[0].setAttribute('aria-pressed','true');
  vm.runInContext('reportBeanCard()',f.context);
  assert.equal(f.calls.messages.at(-1).checked,false);
  assert.equal(f.calls.messages.at(-1).selected_count,2);
  vm.runInContext('renderBeanSelection()',f.context);
  assert.equal(f.calls.messages.at(-1).checked,true,'same revision can report repaired card state');

  assert.deepEqual(vm.runInContext('({startAt,beanSelectedAt,epoch,sessionId,generation})',f.context),before);
  assert.equal(f.calls.rtc,1);
  assert.equal(f.calls.camera,1);
  assert.equal(f.calls.transport,1);
  vm.runInContext(`acceptExperienceBean({id:'yunnan_catimor',name:'云南'},{bean_selection_revision:0});`,f.context);
  vm.runInContext(`acceptExperienceBean({id:'yunnan_catimor',name:'云南'},{bean_selection_revision:1});`,f.context);
  vm.runInContext(`acceptExperienceBean({id:'yunnan_catimor',name:'云南'});`,f.context);
  assert.equal(vm.runInContext('selectedBeanId',f.context),'ethiopia_74110');
  vm.runInContext(`beanChangeAllowed=false;renderBeanSelection();`,f.context);
  assert.ok(cards.every(button=>button.disabled));
  await vm.runInContext('stop()',f.context);
  vm.runInContext(`acceptExperienceBean({id:'yunnan_catimor',name:'云南'},{bean_selection_revision:2});`,f.context);
  assert.equal(vm.runInContext('selectedBeanId',f.context),'ethiopia_74110');
}
{
  const f=fixture();
  await vm.runInContext('start()',f.context);
  vm.runInContext(`acceptExperienceBean({id:'yunnan_catimor',name:'云南'},{bean_selection_revision:0});`,f.context);
  await vm.runInContext('beanActivation',f.context);
  const before={rtc:f.calls.rtc,transport:f.calls.transport,camera:f.calls.camera,closed:f.calls.closed,workers:f.calls.workers};
  const session=vm.runInContext('({epoch,sessionId,generation})',f.context);
  vm.runInContext(`heard.add('old');displayed.add('old');currentState={phase:'grounds',clock:20};brewTimingSent=true;$('brewElapsed').hidden=false;`,f.context);
  vm.runInContext(`applyCupRestart({type:'cup_restarted',choosing_bean:true,bean:null,revision:1,source:'voice'});`,f.context);
  assert.equal(vm.runInContext('choosingBean',f.context),true);
  assert.equal(vm.runInContext('selectedBeanId',f.context),'');
  assert.equal(vm.runInContext('authoritativeBean',f.context),null);
  assert.equal(vm.runInContext('beanSelectionRevision',f.context),1);
  assert.equal(vm.runInContext('heard.size',f.context),0);
  assert.equal(vm.runInContext('displayed.size',f.context),0);
  assert.equal(vm.runInContext('brewTimingSent',f.context),false);
  assert.equal(f.element('brewElapsed').hidden,true);
  assert.equal(f.element('beanSelection').textContent,'等待语音选豆');
  assert.equal(f.element('phase').textContent,'语音选豆');
  assert.equal(f.element('liveBadge').textContent,'● 语音选豆');
  const cards=f.element('beanOptions').querySelectorAll();
  assert.equal(cards[0].attributes['aria-pressed'],'false');
  assert.equal(cards[1].attributes['aria-pressed'],'false');
  assert.ok(cards.every(button=>button.disabled===false));
  assert.deepEqual(
    {rtc:f.calls.rtc,transport:f.calls.transport,camera:f.calls.camera,closed:f.calls.closed,workers:f.calls.workers},
    before);
  assert.deepEqual(vm.runInContext('({epoch,sessionId,generation})',f.context),session);
  vm.runInContext(`applyCupRestart({type:'cup_restarted',choosing_bean:true,bean:null,revision:0});`,f.context);
  assert.equal(vm.runInContext('beanSelectionRevision',f.context),1);
  assert.equal(vm.runInContext('choosingBean',f.context),true);
  const callback=source.slice(source.indexOf('    button.onclick=()=>{')+25,source.indexOf('    };',source.indexOf('    button.onclick=()=>{')));
  f.context.bean={id:'ethiopia_74110',name:'埃塞'};
  vm.runInContext('(function(){'+callback+'})()',f.context);
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.messages.at(-1))),{type:'choose_bean',bean_id:'ethiopia_74110'});
  vm.runInContext(`rtcSettings.provider='omni';experienceReady.rtc.sessionConfig.videoEnabled=true;acceptExperienceBean({id:'ethiopia_74110',name:'埃塞'},{revision:2,source:'voice'});`,f.context);
  await vm.runInContext('beanActivation',f.context);
  assert.equal(vm.runInContext('choosingBean',f.context),false);
  assert.equal(vm.runInContext('selectedBeanId',f.context),'ethiopia_74110');
  assert.equal(f.element('beanSelection').textContent,'已选 埃塞');
  assert.equal(cards[1].attributes['aria-pressed'],'true');
  assert.equal(cards[0].attributes['aria-pressed'],'false');
  assert.deepEqual(vm.runInContext('({epoch,sessionId,generation})',f.context),session);
  assert.deepEqual(
    {rtc:f.calls.rtc,transport:f.calls.transport,camera:f.calls.camera,closed:f.calls.closed,workers:f.calls.workers},
    before);
  vm.runInContext(`applyCupRestart({type:'cup_restarted',choosing_bean:true,revision:1});`,f.context);
  assert.equal(vm.runInContext('selectedBeanId',f.context),'ethiopia_74110');
  assert.equal(vm.runInContext('choosingBean',f.context),false);
}
console.log('Voice selection keeps one RTC connection, defers camera/timer, ignores duplicate selection and stops late camera acquisition.');
