let selectedBeanId=null,beanSelectedAt=null,brewTimingSent=false,completedBrewTiming=null;
let beanSelectionRevision=0,beanChangeAllowed=false,authoritativeBean=null,lastBeanCardReceipt=null;
let choosingBean=false,beanActivation=null,experienceStartedAt=null,experienceReady=null,lateRecordingReleases=[];
import {createBrewGuide} from './brew-guide.js';
import {completionTiming} from './brew-timing.js';
import {createCoffeeAvatar} from './coffee-avatar.js';
import {RecordingLibrary} from './recording.js';
import {HttpTransport, SmartTransport} from './http-transport.js';
import {waitForStartupAudio} from './startup-audio.js';
import {VoiceQA, voicePriority} from './voice-qa.js';
import {RTCVoice, RTCPreview, monitorMicrophone} from './rtc-voice.js';
import {createStageLiveView} from './stage-live.js';
const $=id=>document.getElementById(id),video=$('video');
const stageLive=createStageLiveView(document,location);
let guidePreview=false,guide,avatar,liveGuide=false;
let previewAuthorization=Promise.resolve(null);
let ws,worker,stream,active=false,starting=false,epoch=0,pending=0,callback,clockTimer,sourceKind,startAt,lastCapture=-1;
let currentState={},queue=[],playing=null,objectURL=null,generation=0,audioContext,audioBus,audioDestination,zeroSource;
let speechCatalog={},speechBytes=new Map(),speechReady=new Set(),speechBuffers=new Map(),heard=new Set(),displayed=new Set(),latestRoi=null,lastClockSent=-1;
let framePending=null,latestPreview=null,latestOverview=null,lastOverviewSent=-100,overviewRequested=false,sessionId=null;
let identity,library,recording=null,stopping=null,uploading=false,deleting=false,previewURL=null,previewRecordId=null;
let lastStateReceived=0,connectionInterrupted=false,lastHeartbeat=0;
const visualAlertTerminals=new Set();
let legacyVoiceConfig={enabled:false},rtcSettings=null,voiceTransport='legacy',rtcPrepared=null,rtcResumeClock=null;
function rtcOwnsAudio(){return voiceTransport==='rtc';}
function createLiveTransport(){
  if(rtcOwnsAudio())return new HttpTransport(identity.csrf);
  return new URLSearchParams(location.search).get('transport')==='ws'?new WebSocket(`${location.protocol==='https:'?'wss':'ws'}://${location.host}/ws`):new SmartTransport(identity.csrf);
}
const voice=new VoiceQA({
  snapshot:()=>({available:!rtcOwnsAudio()&&active&&!connectionInterrupted&&!currentState.connection_gap&&!!sessionId,
    session:sessionId,phase:currentState.phase,pours:currentState.pours,timer_deadline:currentState.timer?.deadline??null}),
  request:(path,options)=>{
    discardProactive();
    return api(path,options);
  },
  context:()=>audioContext,
  recordingDestination:()=>recording?.meta.microphone_opt_in?audioDestination:null,
  reserve:()=>{
    discardProactive();
    if(playing&&playing.item.kind!=='voice'&&!playing.gain){
      const item=playing.item;playing=null;queue.push(item);pruneQueue();
    }
  },
  enqueue:item=>{queue.push(item);queue.sort((a,b)=>voicePriority(b)-voicePriority(a));void playNext();},
  drop:()=>{queue=queue.filter(item=>item.kind!=='voice');if(playing?.item.kind==='voice')haltPlaying('obsolete');},
  telemetry:metric=>console.debug('[voice-latency]',metric),
  render:({status,text,latency,question,answer,clear,muted,enabled,warning})=>{
    if(rtcOwnsAudio())return;
    if(warning)notice(warning);
    const elapsed=latency?.since_last_voiced_frame_ms??latency?.since_request_ms;
    const timing=status==='speaking'&&Number.isFinite(elapsed)?` · ${latency.since_last_voiced_frame_ms===null?'请求':'尾音'}→调度 ${latency.since_last_voiced_frame_ms===null?'':'~'}${(elapsed/1000).toFixed(2)}秒`:'';
    $('voiceStatus').textContent=text+timing;$('voiceBarista').dataset.status=status;
    if(clear){$('voiceQuestion').textContent='';$('voiceAnswer').textContent='';}
    if(question!==undefined)$('voiceQuestion').textContent=question;
    if(answer!==undefined)$('voiceAnswer').textContent=answer;
    $('voiceMute').disabled=!enabled||!active;
    $('voiceMute').textContent=muted?'开启麦克风':'静音麦克风';
    $('voiceMute').setAttribute('aria-pressed',String(!!muted));
  },
});
voice.wake=()=>{queueMicrotask(()=>{void playNext();});};
// The SDK analysis track is TTS before output delay/volume, not a physical-speaker recording.
function recordRTCTrack(track,microphone=false){
  if(!recording||microphone&&!recording.meta.microphone_opt_in||!audioContext||!audioDestination)return;
  const source=audioContext.createMediaStreamSource(new MediaStream([track]));
  source.connect(audioDestination); // Recording only: SDK owns the sole speaker path.
  return ()=>source.disconnect();
}
let rtcOutputOwner=null;
function followRTCOutput(track,record=false){
  const owner={track};rtcOutputOwner=owner;
  guide?.setLipsyncTrack?.(track);
  const releaseRecording=record?recordRTCTrack(track):null;
  let released=false;
  return ()=>{
    if(released)return;released=true;
    try {releaseRecording?.();} finally {
      if(rtcOutputOwner===owner){
        rtcOutputOwner=null;guide?.setLipsyncTrack?.(null);guide?.setSpeaking?.(0);guide?.setLipFrame52?.(null);
      }
    }
  };
}
const rtc=new RTCVoice({request:api,
  onVoiceStatus:event=>guide?.setVoiceStatus?.(event),
  onLipFrame:event=>guide?.setLipFrame52?.(event?.blendshapes ?? null),
  onPlayback:event=>{
    guide?.onRtcPlayback?.(event);
    if(active&&rtcOwnsAudio()&&(event?.type==='start'||event?.type==='end')&&typeof event.playbackId==='string'){
      send({type:'rtc_playback',state:event.type,playback_id:event.playbackId,utterance_kind:event.kind,
        ...(event.utteranceId?{utterance_id:event.utteranceId}:{}),
        ...(event.key?{key:event.key}:{}),...(event.reason?{reason:event.reason}:{}),
        ...(Number.isFinite(event.positionMs)?{position_ms:Math.round(event.positionMs)}:{}),
        ...(Number.isFinite(event.playbackDurationMs)?{playback_duration_ms:Math.round(event.playbackDurationMs)}:{}),
        ...(typeof event.text==='string'&&event.text?{text:event.text.slice(0,1200)}:{})});
    }
  },
  onRecovery:()=>{
    if(active&&!document.hidden&&!connectionInterrupted){
      if(choosingBean){void rtc.resume();return;}
      rtcResumeClock=sourceTime();send({type:'clock',t:rtcResumeClock});
    }
  },
  onCaption:({role,text,clear,clearAnswer})=>{
    if(!rtcOwnsAudio())return;
    if(clear)$('voiceQuestion').textContent='';
    if(clear||clearAnswer)$('voiceAnswer').textContent='';
    if(role==='user')$('voiceQuestion').textContent=text;
    if(role==='assistant')$('voiceAnswer').textContent=text;
  },
  guidanceState:()=>({session:sessionId,epoch,phase:currentState.phase,phase_since:currentState.proactive_context?.phase_since,
    valid_reminders:currentState.valid_reminders,sourceTime:sourceTime(),progress:currentState.rtc_progress}),
  watchInput:(track,report)=>monitorMicrophone(track,report,audioContext),
  onGuidance:event=>{
    console.debug('[rtc-guidance]',event);
    if(active&&typeof event?.id==='string'&&event.id&&(!choosingBean||event.id.startsWith('opening:')))
      send({type:'rtc_progress_receipt',id:event.id,stage:event.stage,
        ...(Number.isInteger(event.turn) ? {turn:event.turn,source:event.source,attempt:event.attempt} : {}),
        ...(typeof event.reason==='string'&&event.reason ? {reason:event.reason} : {}),
        ...(typeof event.ai_status==='string'&&event.ai_status ? {ai_status:event.ai_status} : {}),
        ...(Number.isFinite(event.wait_to_submit_ms) ? {wait_to_submit_ms:event.wait_to_submit_ms} : {}),
        ...(Number.isFinite(event.submit_to_play_ms) ? {submit_to_play_ms:event.submit_to_play_ms} : {}),
        ...(Number.isFinite(event.wait_to_play_ms) ? {wait_to_play_ms:event.wait_to_play_ms} : {})});
  },
  recordInput:track=>recordRTCTrack(track,true),recordOutput:track=>followRTCOutput(track,true),
  available:()=>active&&!connectionInterrupted&&!currentState.connection_gap&&!!sessionId,
  render:({status,text,muted,reconnect})=>{
    if(!rtcOwnsAudio())return;
    stageLive?.voiceStatus(status);
    $('voiceStatus').textContent=text;$('voiceBarista').dataset.status=status;
    $('voiceMute').disabled=!active||!rtc.available()||['idle','connecting','stopping'].includes(status);
    $('voiceMute').textContent=reconnect?'重连语音':muted?'开启麦克风':'静音麦克风';
    $('voiceMute').setAttribute('aria-pressed',String(!!muted));
  },
});
const previewVoice=new RTCPreview({request:api,onPlayback:event=>guide?.onRtcPlayback?.(event),authorize:()=>previewAuthorization,
  recordOutput:track=>followRTCOutput(track),
  render:({status,text})=>{
    if(!guidePreview)return;
    $('voiceStatus').textContent=status==='failed'?'演练语音连接失败，视觉演示仍可使用':status==='idle'?'演练语音未连接':text;
    $('voiceBarista').dataset.status=status;
  },
});
function notice(text){if(stageLive)stageLive.notice(text);else $('notice').textContent=text;}
function sourceTime(){if(choosingBean)return 0;return sourceKind==='camera'?(performance.now()-startAt)/1000:video.currentTime;}
function send(value){if(ws?.readyState===WebSocket.OPEN)ws.send(JSON.stringify(value));}
function visualAlertReceipt(item,state){
  const id=item?.event?.payload?.visual_alert_id;
  if(!id||visualAlertTerminals.has(id))return;
  if(state!=='started')visualAlertTerminals.add(id);
  send({type:'playback',key:item.event.key,state,source_time:sourceTime(),speech_id:id,visual_alert_id:id});
}
function retainQueue(keep){
  queue=queue.filter(item=>{
    if(keep(item))return true;
    visualAlertReceipt(item,'discarded');
    return false;
  });
}
function discardProactive(){
  retainQueue(item=>!item.event?.payload?.proactive);
  if(playing?.item.event?.payload?.proactive)haltPlaying('interrupted');
}
function relevant(event){
  if(event.payload?.proactive){
    const context=currentState.proactive_context;
    return !connectionInterrupted&&!currentState.connection_gap&&!!context&&
      (!event.payload.correction||currentState.valid_reminders?.includes(event.key))&&
      (event.payload.visual_revision===undefined||event.payload.visual_revision===currentState.visual_health?.revision)&&
      event.phase===currentState.phase&&event.payload.phase_since===context.phase_since&&
      event.payload.turn===context.turn&&event.payload.pours===currentState.pours&&
      JSON.stringify(event.payload.pending_actions)===JSON.stringify(currentState.pending_actions||[]);
  }
  if(event.key==='start')return true;
  if(connectionInterrupted||currentState.connection_gap)return false;
  if(event.payload?.timer_deadline!==undefined&&event.payload.timer_deadline===currentState.timer?.deadline&&event.key===currentState.timer?.key)
    return sourceTime()>=event.payload.timer_deadline&&sourceTime()-event.t<8;
  if(currentState.valid_reminders&&!currentState.valid_reminders.includes(event.key))return false;
  // Rinse advice can be queued while quality checking advances to adding grounds.
  if(['discard_rinse','discard_check'].includes(event.key))return currentState.pours===0&&currentState.rinse_guidance?.moved_at==null&&currentState.rinse_guidance?.status!=='not_needed';
  if(event.payload?.timer_deadline!==undefined)return event.payload.timer_deadline===currentState.timer?.deadline||
    (event.key==='done_timer'&&currentState.timed_finish_hint&&event.phase===currentState.phase)||
    (['ready','ready_preparation_check'].includes(event.key)&&currentState.phase==='next_pour'&&sourceTime()-event.t<8);
  return event.phase===currentState.phase||event.priority>=3;
}
function speechId(event){if(event.payload?.visual_alert_id)return event.payload.visual_alert_id;return event.key==='start'?'start':`${event.key}:${event.payload?.timer_deadline??event.t}`;}
async function preload(audio){
  if(!speechBytes.has(audio.url))speechBytes.set(audio.url,fetch(audio.url,{credentials:'same-origin'}).then(r=>{if(!r.ok)throw Error('语音下载失败');return r.arrayBuffer();}).then(bytes=>{speechReady.add(audio.url);return bytes;}).catch(error=>{speechBytes.delete(audio.url);throw error;}));
  return speechBytes.get(audio.url);
}
async function audioBuffer(audio){
  if(!speechBuffers.has(audio.url))speechBuffers.set(audio.url,preload(audio).then(bytes=>audioContext.decodeAudioData(bytes.slice(0))).catch(error=>{speechBuffers.delete(audio.url);throw error;}));
  return speechBuffers.get(audio.url);
}
async function api(path,options={}) {
  const headers={...options.headers};if(identity?.csrf)headers['X-CSRF-Token']=identity.csrf;
  let body=options.body;if(options.json!==undefined){headers['Content-Type']='application/json';body=JSON.stringify(options.json);}
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),options.timeout??60000);
  const abort=()=>controller.abort();options.signal?.addEventListener('abort',abort,{once:true});
  if(options.signal?.aborted)abort();
  let response,data;
  try {
    response=await fetch(path,{method:options.method||'GET',headers,body,credentials:'same-origin',signal:controller.signal,...(options.keepalive?{keepalive:true}:{})});
    if(response.ok&&options.onPart)return await VoiceQA.readResponse(response,{signal:controller.signal,onPart:options.onPart});
    try {data=await response.json();}catch(_){const error=Error(`服务器暂时不可用（HTTP ${response.status}），请重试。`);error.status=response.status;throw error;}
  }
  finally {clearTimeout(timeout);options.signal?.removeEventListener('abort',abort);}
  if(!response.ok){const error=Error(typeof data.detail==='string'?data.detail:JSON.stringify(data.detail||'请求失败'));error.status=response.status;error.detail=data.detail;
    if(response.status===429){
      const retryAfter=response.headers.get('Retry-After');
      if(typeof retryAfter==='string'&&/^\d{1,6}(?:\.\d{1,3})?$/.test(retryAfter.trim()))error.retryAfterMs=Number(retryAfter)*1000;
    }
    throw error;}
  return data;
}
function renderBeanSelection() {
  for(const button of $('beanOptions').querySelectorAll('button')){
    button.setAttribute('aria-pressed',String(button.dataset.beanId===selectedBeanId));
    button.disabled=(active&&!choosingBean&&!beanChangeAllowed)||starting||!!stopping||!!beanActivation;
  }
  $('start').textContent='开始体验';
  $('start').disabled=!identity||active||starting||!!stopping||uploading||deleting;
  stageLive?.render({canStart:!!identity&&!stopping&&!uploading&&!deleting,active,starting,
    workflowPaused:currentState.omni_workflow_paused===true});
  reportBeanCard();
}
function reportBeanCard(bean, revision){
  const card=bean&&typeof bean.id==='string'?bean:authoritativeBean;
  const rev=Number.isInteger(revision)?revision:beanSelectionRevision;
  if(!active||!sessionId||!card||card.id!==selectedBeanId||ws?.readyState!==WebSocket.OPEN)return;
  const cards=[...$('beanOptions').querySelectorAll('button')];
  const target=cards.find(button=>button.dataset.beanId===card.id);
  if(!target)return;
  const selected=cards.filter(button=>button.getAttribute('aria-pressed')==='true');
  const rect=target.getBoundingClientRect();
  const value={type:'bean_card_rendered',bean_id:card.id,revision:rev,
    checked:selected.length===1&&selected[0]===target,selected_count:selected.length,
    label:$('beanSelection').textContent.slice(0,160),visible:rect.width>0&&rect.height>0};
  const receipt=JSON.stringify([sessionId,value]);
  if(receipt===lastBeanCardReceipt)return;
  send(value);lastBeanCardReceipt=receipt;
}
async function loadBeans() {
  const {beans}=await api('/api/beans');
  for(const bean of beans){
    const button=document.createElement('button');
    button.type='button';button.className='bean-option';button.dataset.beanId=bean.id;
    const title=document.createElement('strong');title.textContent=bean.name;
    const notes=document.createElement('span');notes.textContent=bean.tastingNotes.join(' · ');
    const origin=document.createElement('small');origin.textContent=bean.origin+' · '+bean.process+' · '+bean.altitude;
    button.append(title,notes,origin);
    button.onclick=()=>{
      if(choosingBean&&active&&!starting&&!stopping&&!beanActivation){
        globalThis._pageChoseBean=true;
        send({type:'choose_bean',bean_id:bean.id});return;
      }
      if(active&&!choosingBean&&beanChangeAllowed&&!starting&&!stopping&&!beanActivation){
        if(bean.id!==selectedBeanId)send({type:'choose_bean',bean_id:bean.id,expected_revision:beanSelectionRevision,request_id:crypto.randomUUID()});
        return;
      }
      if(active||starting||stopping)return;
      if(beanSelectedAt===null){beanSelectedAt=performance.now();brewTimingSent=false;$('brewElapsed').hidden=true;}
      selectedBeanId=bean.id;$('beanSelection').textContent='已选 '+bean.name;
      renderBeanSelection();
    };
    $('beanOptions').append(button);
  }
  renderBeanSelection();
}

async function boot() {
  guidePreview=new URLSearchParams(location.search).get('guidePreview')==='1';
  $('start').disabled=true;
  if(guidePreview){
    previewAuthorization=(async()=>{
      try {
        identity=await api('/api/auth/me');
        const config=await api('/api/voice/config');
        if(!config.rtc?.enabled)throw Error('RTC unavailable');
        return config.rtc;
      } catch(error) {
        notice(error.status===401?'演练语音需要登录当前站点；视觉演示仍可使用。':'当前预览无法连接RTC语音；视觉演示仍可使用。');
        if(error.status===401){const link=document.createElement('a');link.href='/login';link.textContent=' 登录';$('notice').append(link);}
        return null;
      }
    })();
  }
  try {guide=await createBrewGuide({preview:guidePreview,...(guidePreview?{voice:{speak:text=>previewVoice.speak(text),speakAndWait:(text,options)=>previewVoice.speakAndWait(text,options),cancel:()=>previewVoice.cancel(),setEnabled:value=>previewVoice.setEnabled(value)}}:{})});}catch(error){notice(error.message);}
  if(guidePreview){await previewAuthorization;return;}
  const avatarElement=$('coffeeAvatar');
  if(avatarElement)avatar=createCoffeeAvatar(avatarElement);
  try {
    identity=await api('/api/auth/me');$('account').textContent=identity.username;await loadBeans();
    await api('/api/voice/config').then(config=>{
      liveGuide=config.live_guide===true;
      legacyVoiceConfig=config;rtcSettings=config.rtc;voiceTransport=rtcSettings?.enabled===true?'rtc':'legacy';
      rtc.configure(rtcSettings);voice.configure(rtcOwnsAudio()?{enabled:false}:config);
      if(rtcOwnsAudio())rtc.show('idle');
      if(liveGuide) $('guideVoiceHelp').textContent='开始后，老师会主动打招呼。你可以直接问手冲、器具、风味和本次配方。';
    }).catch(()=>voice.configure({enabled:false}));
    try {speechCatalog=(await api('/api/speech/catalog')).clips;
      if(!rtcOwnsAudio()&&speechCatalog.start)await preload(speechCatalog.start);
      void (async()=>{const keys=['paper','paper_check','paper_open','rinse','first','bloom','ready','next','drain','done_timer',...Object.keys(speechCatalog)];
        const clips=[...new Set(keys)].map(k=>speechCatalog[k]).filter(Boolean);
        if(rtcOwnsAudio())return;
        for(let i=0;i<clips.length;i+=4)await Promise.allSettled(clips.slice(i,i+4).map(preload));})().catch(()=>{});
    } catch(_){/* Server speech remains available if preload fails. */}
    library=await RecordingLibrary.open(identity.username);await refreshRecordings();
  } catch(error) {
    if(error.status===401){location.replace(stageLive?'/login?view=stage':'/login');return;}
    notice(error.message+' 若暂不保存，可关闭“保存音视频数据”。');
  }
  renderBeanSelection();
}
const booted=boot();
function sendPacket(meta,data){
  if(!active || ws?.readyState!==1 || ws.bufferedAmount>512*1024)return false;
  const header=new TextEncoder().encode(JSON.stringify({...meta,epoch}));
  const result=new Uint8Array(4+header.byteLength+data.byteLength);
  new DataView(result.buffer).setUint32(0,header.byteLength);result.set(header,4);result.set(new Uint8Array(data),4+header.byteLength);
  ws.send(result);return true;
}
function packet(meta,data){
  if(!active)return false;
  const row={meta,data};
  if(meta.quality==='overview'){latestOverview=row;overviewRequested=false;}else latestPreview=row;
  flushFrames();return true;
}
function flushFrames(){
  if(!active||framePending||ws?.readyState!==1)return;
  if(!latestPreview&&!latestOverview)return;
  const watchCarafe=currentState.pours===0&&['watching','reminders_complete'].includes(currentState.rinse_guidance?.status);
  const overviewInterval=watchCarafe||currentState.phase==='discard_rinse'?1:['acquire','dripper','paper','rinse','grounds'].includes(currentState.phase)?2:4;
  const overviewDue=!latestRoi||sourceTime()-lastOverviewSent>=overviewInterval;
  if(overviewDue&&!latestOverview&&!overviewRequested){overviewRequested=true;worker?.postMessage({type:'overview.now'});return;}
  const row=overviewDue?latestOverview:latestPreview;
  if(!row)return;
  if(row.meta.quality!=='overview'&&latestRoi===null)return;
  if(row.meta.quality!=='overview'&&latestRoi?.box&&!row.meta.roi)return;
  if(sendPacket(row.meta,row.data)){
    framePending={id:row.meta.frame_id,sent:performance.now()};
    if(row.meta.quality==='overview'){lastOverviewSent=sourceTime();latestOverview=null;}
    else latestPreview=null;
  }
}

function appendEvent(event){
  const id=speechId(event);if(event.kind==='speech'&&displayed.has(id))return;
  if(event.kind==='speech')displayed.add(id);
  recording?.log('assistant.event',{event});
  if(event.kind!=='speech')return;
  const obsoleteGrounds=currentState.phase!=='grounds'&&currentState.observed_steps?.grounds==='user_reported'&&
    ['grounds','grounds_wait'].includes(event.key);
  if(!obsoleteGrounds)$('message').textContent=event.text;
  const row=document.createElement('div');row.textContent=`${event.t.toFixed(1)}s · ${event.text}`;
  $('events').prepend(row);while($('events').children.length>80)$('events').lastChild.remove();
}
function haltPlaying(reason) {
  if(!playing)return;
  const old=playing;playing=null;old.audio.pause();old.node.disconnect();old.gain?.disconnect();
  avatar?.stop();
  voice.outputChanged(false,null,reason);
  if(old.item.kind==='voice'){voice.ended(old.item.turn,reason);return;}
  if(old.item.event.payload?.visual_alert_id)visualAlertReceipt(old.item,reason);
  else send({type:'playback',key:old.item.event.key,state:reason,source_time:sourceTime(),speech_id:speechId(old.item.event)});
  recording?.log('audio.playback',{key:old.item.event.key,state:reason,text:old.item.event.text,source_time:sourceTime()});
}
async function playNext(){
  if(rtcOwnsAudio()){queue=[];return;}
  if(playing || !active)return;
  while(queue.length){
    if(queue[0].kind!=='voice'){if(!voice.canStartReminder())return;}
    else if(voice.capturing)return;
    const item=queue.shift();
    if(item.kind==='voice'){
      if(!voice.valid(item.turn)){voice.ended(item.turn,'obsolete');continue;}
      const own=generation,token={item,audio:{pause(){}},node:{disconnect(){}}};playing=token;
      voice.outputChanged(true);
      try {
        const bytes=Uint8Array.from(atob(item.audio),c=>c.charCodeAt(0));item.audio=null;
        const buffer=await audioContext.decodeAudioData(bytes.buffer);
        if(!active||own!==generation||playing!==token)return;
        if(!voice.valid(item.turn)){playing=null;voice.outputChanged(false);voice.ended(item.turn,'obsolete');continue;}
        const node=audioContext.createBufferSource();node.buffer=buffer;
        node.connect(audioBus);
        token.node=node;token.audio={pause:()=>{try{node.stop();}catch(_){}}};
        node.onended=()=>{if(playing!==token)return;haltPlaying('ended');void playNext();};
        node.start();const scheduledAt=voice.now();avatar?.play(buffer,()=>audioContext.currentTime);voice.speaking(item.turn,scheduledAt);return;
      }catch(_){if(own!==generation||playing!==token)return;playing=null;voice.outputChanged(false);voice.ended(item.turn,'failed');continue;}
    }
    const id=speechId(item.event);
    if(heard.has(id))continue;
    if(sourceTime()>item.expires_at||!relevant(item.event)){visualAlertReceipt(item,'discarded');continue;}
    const own=generation,token={item,audio:{pause(){}},node:{disconnect(){}}};playing=token;
    try {
      const cached=speechReady.has(item.audio.url),buffer=await audioBuffer(item.audio);
      if(!active||own!==generation||playing!==token){visualAlertReceipt(item,'discarded');return;}
      if(sourceTime()>item.expires_at || !relevant(item.event)){playing=null;visualAlertReceipt(item,'discarded');continue;}
      if(!voice.canStartReminder()){playing=null;queue.push(item);pruneQueue();return;}
      const node=audioContext.createBufferSource(),gain=audioContext.createGain();node.buffer=buffer;
      node.connect(gain);gain.connect(audioBus);token.gain=gain;
      token.node=node;token.audio={pause:()=>{try{node.stop();}catch(_){}}};heard.add(id);
      const t=sourceTime();
      node.onended=()=>{if(playing!==token)return;haltPlaying('ended');void playNext();};
      node.start();avatar?.play(buffer,()=>audioContext.currentTime);
      if(item.event.payload?.proactive){
        appendEvent(item.event);
        $('voiceQuestion').textContent='';
        $('voiceAnswer').textContent=item.event.text;
      }
      const session=sessionId,live=()=>active&&own===generation&&playing===token&&sessionId===session;
      const valid=()=>live()&&relevant(item.event);
      voice.outputChanged(true,{
        valid,
        duck:muted=>{
          if(!live())return;
          const t=audioContext.currentTime;
          gain.gain.cancelScheduledValues(t);gain.gain.setValueAtTime(gain.gain.value,t);
          gain.gain.linearRampToValueAtTime(muted?0:1,t+.02);
          avatar?.setQuiet(muted);
        },
        cancel:(reason='interrupted')=>{if(!live())return false;haltPlaying(reason);return true;},
      });
      if(item.event.payload?.visual_alert_id)visualAlertReceipt(item,'started');
      else send({type:'playback',key:item.event.key,state:'started',source_time:t,event_t:item.event.t,
        audio_ready_t:t,cached,speech_id:id,output_latency:audioContext.outputLatency||0});
      recording?.log('audio.playback',{key:item.event.key,state:'started',text:item.event.text,source_time:t,
        event_t:item.event.t,cached,speech_id:id,output_latency:audioContext.outputLatency||0});
    } catch(_){visualAlertReceipt(item,'failed');if(own!==generation||playing!==token)return;playing=null;voice.outputChanged(false);notice('语音播放失败，请查看文字提示。');continue;}
    return;
  }
}
function localTimers(){
  if(!active||choosingBean)return;
  const timer=currentState.timer,t=sourceTime();
  renderProgress(t);
  if(timer && currentState.phase==='wait' && !connectionInterrupted && !currentState.connection_gap)guide?.updateCountdown?.(Math.max(0,timer.deadline-t));
  if(connectionInterrupted||currentState.connection_gap)return;
  if(timer){
    $('timer').innerHTML=Math.ceil(Math.max(0,timer.deadline-t))+'<small>秒</small>';
    if(t>=timer.deadline&&speechCatalog[timer.key]){
      const event={kind:'speech',key:timer.key,text:timer.text,t:timer.deadline,phase:timer.phase,priority:timer.key.endsWith('_check')?3:2,
        evidence_t:timer.deadline,payload:{timer_deadline:timer.deadline}};
      appendEvent(event);receiveSpeech({event,audio:speechCatalog[timer.key],expires_at:timer.deadline+8});
    }
  }
}
function receiveSpeech(item){
  if(rtcOwnsAudio())return;
  if(item.event.payload?.proactive&&voice.blocking&&!item.event.payload?.visual_alert)return;
  if(visualAlertTerminals.has(item.event.payload?.visual_alert_id))return;
  if(sourceTime()>item.expires_at||!relevant(item.event)){visualAlertReceipt(item,'discarded');return;}
  const id=speechId(item.event);if(heard.has(id)||queue.some(q=>q.kind!=='voice'&&speechId(q.event)===id)||playing?.item.kind!=='voice'&&playing&&speechId(playing.item.event)===id)return;
  // Begin fetching immediately, even while an earlier sentence is playing.
  void preload(item.audio).catch(()=>{});
  if(!voice.blocking&&(item.event.priority>=3||item.event.payload?.timer_deadline!==undefined)&&playing?.item.kind!=='voice'&&playing&&voicePriority(playing.item)<2)haltPlaying('interrupted');
  retainQueue(q=>q.kind==='voice'||q.event.key!==item.event.key&&relevant(q.event)&&sourceTime()<=q.expires_at);
  queue.push(item);pruneQueue();void playNext();
}
function pruneQueue(){
  queue.sort((a,b)=>voicePriority(b)-voicePriority(a));
  let coaches=0;retainQueue(q=>q.kind==='voice'||sourceTime()<=q.expires_at&&relevant(q.event)&&++coaches<=3);
}
function state(value){
  const revision=Number.isInteger(value.bean_selection_revision)?value.bean_selection_revision:0;
  if(authoritativeBean&&revision<beanSelectionRevision)value={...value,bean:authoritativeBean,bean_selection_revision:beanSelectionRevision};
  else beanChangeAllowed=value.bean_change_allowed===true;
  if(!choosingBean&&value.bean)syncExperienceBean(value.bean,{revision});
  if(choosingBean){
    if(value.bean)acceptExperienceBean(value.bean,{
      source:value.bean_selection_source,opening:value.bean_selection_opening,revision:value.bean_selection_revision,
      covers_action:value.bean_selection_source==='voice'?'place_dripper':null,
    });
    if(choosingBean){
      currentState=value;lastStateReceived=performance.now();
      guide?.setStageState?.(value,{active,interrupted:connectionInterrupted});
      if(rtcOwnsAudio()&&rtc.status==='paused'&&!document.hidden&&!connectionInterrupted&&!value.connection_gap)void rtc.resume();
      $('phase').textContent='语音选豆';$('timer').innerHTML='—<small>秒</small>';
      $('message').textContent='告诉小熊你想喝哪支咖啡豆，也可以点选下方豆卡。';
      return;
    }
  }
  if(value.phase==='done'&&!brewTimingSent&&beanSelectedAt!==null){
    const timing=completionTiming({selectionAt:beanSelectedAt,startAt,now:performance.now(),
      source:sourceKind==='file'?'replay':'camera',firstPourSourceTime:value.first_pour_source_t});
    const seconds=timing.seconds;
    if(Number.isFinite(seconds)&&seconds>=0){
      brewTimingSent=true;const rounded=Math.ceil(seconds);
      $('brewElapsed').textContent=`${sourceKind==='file'?'录像回放':'本次冲煮'} · 从选豆到滴滤完成 ${Math.floor(rounded/60)}分${rounded%60}秒`;
      if(timing.preparation_seconds!==undefined)
        $('brewElapsed').textContent+=` · 准备 ${Math.ceil(timing.preparation_seconds)}秒 · 冲煮 ${Math.ceil(timing.brewing_seconds)}秒`;
      $('brewElapsed').hidden=false;
      completedBrewTiming={bean_id:selectedBeanId,...timing};
      send({type:'brew_timing',...completedBrewTiming});
      recording?.log('brew.timing',timing);
    }
  }
  if(value.phase!==currentState.phase)recording?.log('assistant.phase',{state:value,source_time:sourceTime()});
  if(currentState.phase==='grounds'&&value.phase==='first_pour'&&value.observed_steps?.grounds==='user_reported')
    $('message').textContent='已按你的确认记录加粉完成。';
  currentState=value;renderBeanSelection();if(rtcOwnsAudio()){if(active&&!document.hidden&&!connectionInterrupted&&!value.connection_gap&&rtc.status==='paused'&&(rtcResumeClock===null||value.clock>=rtcResumeClock-.02)){rtcResumeClock=null;void rtc.resume();}rtc.offerProgress(value.rtc_progress);rtc.flushGuidance();}guide?.update(value,{active,interrupted:connectionInterrupted||value.omni_workflow_paused===true});lastStateReceived=performance.now();$('phase').textContent=value.label;renderProgress(sourceTime());
  voice.sync();
  $('timer').innerHTML=(value.remaining===null?'—':Math.ceil(value.remaining))+'<small>秒</small>';
  $('pourCount').textContent=`已观察注水 ${value.pours} / ${value.target_pours} 次`;
  $('steps').lastElementChild.textContent=value.target_pours>2?'后续注水 / 滴滤':'第二次注水 / 滴滤';
  const phaseIndex={dripper:0,paper:1,rinse:2,discard_rinse:2,grounds:4,first_pour:5,pouring:value.pours===1?5:6,wait:5,intermediate_wait:6,next_pour:6,drawdown:6,done:6}[value.phase];
  [...$('steps').children].forEach((li,i)=>li.classList.toggle('active',i===phaseIndex));
  retainQueue(q=>q.kind==='voice'?voice.valid(q.turn):relevant(q.event)&&sourceTime()<=q.expires_at);
  if(playing && (playing.item.kind==='voice'?!voice.valid(playing.item.turn):!relevant(playing.item.event)))haltPlaying('obsolete');
  void playNext();
}
const pendingLabels={paper_checked:'请检查滤纸主要纸面已润湿并撑开',next_ready:'请确认水面已下降'};
function renderProgress(t){
  if(rtcOwnsAudio())rtc.show(rtc.status);else $('voiceMute').disabled=!voice.enabled||!active;
  const elapsed=Math.max(0,(currentState.step_elapsed||0)+Math.max(0,t-(currentState.clock??t)));
  $('stepTime').textContent=currentState.phase?`本步骤已用 ${Math.floor(elapsed)} 秒`:'等待开始';
  $('stepExpected').textContent=currentState.step_expected_seconds?(elapsed>=currentState.step_expected_seconds?'已到进展检查时间':`参考用时 ${currentState.step_expected_seconds} 秒`):'根据画面确认进展';
  const pending=currentState.pending_actions||[];
  $('pendingActions').textContent=pending.map(key=>pendingLabels[key]||key).join('；');
  $('pendingActions').hidden=!pending.length;
  for(const button of document.querySelectorAll('[data-pending-action]'))button.hidden=!pending.includes(button.dataset.action);
  const gap=!!currentState.connection_gap;
  $('confirmGrounds').hidden=currentState.can_confirm_grounds!==true;
  $('resumeConfirm').hidden=!gap;
  for(const button of document.querySelectorAll('[data-action]'))button.disabled=!active||choosingBean||connectionInterrupted;
  $('confirmGrounds').disabled=!active||connectionInterrupted||gap||currentState.can_confirm_grounds!==true;
  if(connectionInterrupted)$('liveBadge').textContent='● 连接中断，正在恢复';
  else if(gap)$('liveBadge').textContent='● 进度已保留，请确认离线操作';
  else if(rtcSettings?.provider==='omni')$('liveBadge').textContent='● 麦麦语音 · 口头或手动确认步骤';
  else if(t-(currentState.last_observed>=0?currentState.last_observed:0)>7)$('liveBadge').textContent='● 画面更新较慢，请保持器具可见';
  else $('liveBadge').textContent='● 正在观察';
}
async function prepareAudio() {
  if(!audioContext) {
    audioContext=new AudioContext();audioBus=audioContext.createGain();audioDestination=audioContext.createMediaStreamDestination();
    audioBus.connect(audioContext.destination);audioBus.connect(audioDestination);
    zeroSource=audioContext.createConstantSource();zeroSource.offset.value=0;zeroSource.connect(audioBus);zeroSource.start();
  }
  await audioContext.resume();
  if(!rtcOwnsAudio()&&speechCatalog.start)await audioBuffer(speechCatalog.start);
}
async function prepareBrewSource(own){
    let nextStream=null,openedURL=null;
    if(sourceKind==='camera'){
      nextStream=await navigator.mediaDevices.getUserMedia({audio:false,video:{width:{ideal:1920,max:1920},height:{ideal:1080,max:1080},frameRate:{ideal:30},facingMode:'environment'}});
      if(own!==generation){nextStream.getTracks().forEach(t=>t.stop());return;}
      stream=nextStream;video.srcObject=stream;
    } else {
      video.srcObject=null;
      const file=$('file').files[0];if(!file)throw Error('请先选择一个本地视频。');
      openedURL=objectURL=URL.createObjectURL(file);video.src=objectURL;
      await new Promise((resolve,reject)=>{if(video.readyState>=1)return resolve();video.onloadedmetadata=resolve;video.onerror=()=>reject(Error('视频无法读取'));});
      video.currentTime=0;
    }
    await video.play();video.pause();
    if(own!==generation){
      if(nextStream&&stream===nextStream){nextStream.getTracks().forEach(t=>t.stop());stream=null;video.srcObject=null;}
      if(openedURL&&objectURL===openedURL){URL.revokeObjectURL(openedURL);objectURL=null;}
    }
}
function bindExperienceTransport(transport,own){
    transport.onconnectionstate=event=>{if(!active||own!==generation||ws!==transport)return;if(event.state==='connected'&&event.resumed){connectionInterrupted=false;framePending=null;rtcResumeClock=sourceTime();if(choosingBean){rtcResumeClock=null;if(!document.hidden)void rtc.resume();}else send({type:'clock',t:rtcResumeClock});}if(event.state==='reconnecting'){connectionInterrupted=true;guide?.update(currentState,{active,interrupted:true});void voice.sync();if(rtcOwnsAudio())rtc.pause();haltPlaying('connection_lost');retainQueue(()=>false);framePending=null;notice('连接中断，正在恢复；本机录制和已有进度保留。');}renderProgress(sourceTime());};
    transport.onclose=event=>{if(active&&own===generation&&ws===transport){recording?.log('transport.closed',{code:event.code,reason:event.reason,clean:event.wasClean,buffered_bytes:ws?.bufferedAmount||0});notice(event.code===4401?'登录已过期，本机录制已保留，请重新登录。':'连接已断开，已停止观察和播放，本机录制仍保留。');void stop('connection_lost');}};
}
async function beginBrewMedia(ready,own,clickedAt,preserveRTC=false){
    const omni=rtcSettings?.provider==='omni';
    if($('saveData').checked&&!library)library=await RecordingLibrary.open(identity.username);
    if(own!==generation)return;
    if(sourceKind!=='camera' && video.currentTime>.001) {
      await new Promise(resolve=>{video.addEventListener('seeked',resolve,{once:true});video.currentTime=0;});
    }
    if($('saveData').checked) {
      recording=await library.begin({video,sourceKind,serverSession:ready.session,audioStream:audioDestination.stream,includeMicrophone:$('recordMic').checked,
        onError:error=>{notice(error.message);void stop('recording_error');},
        onStatus:meta=>{
          $('recordingStatus').textContent=`正在本机保存 · ${meta.name} · ${(meta.total_bytes/1048576).toFixed(1)} MB`;
          for(const element of document.querySelectorAll('[data-recording-info]'))if(element.dataset.recordingInfo===meta.record_id)
            element.textContent=`${(meta.total_bytes/1048576).toFixed(1)} MB · ${Math.round(meta.duration_seconds)} 秒 · 录制中`;
        }});
      recording.log('startup.timing',{click_to_recording_seconds:(recording.started-clickedAt)/1000});
      $('recordingStatus').textContent=recording.meta.microphone_opt_in?'正在本机保存原画面和助手声音，麦克风开启时同步录入':'正在本机保存原画面和 AI 播放声音';
    } else $('recordingStatus').textContent='本次未开启音视频保存';
    if(own!==generation){await recording?.stop('start_cancelled');recording=null;return;}
    choosingBean=false;clearInterval(clockTimer);
    active=true;pending=0;lastCapture=-1;startAt=recording?.started||performance.now();
    if(typeof visualAlertTerminals!=='undefined')visualAlertTerminals.clear();currentState={};connectionInterrupted=false;guide?.update(currentState,{active});lastStateReceived=performance.now();heard.clear();displayed.clear();latestRoi=null;lastClockSent=-1;
    framePending=null;latestPreview=null;latestOverview=null;lastOverviewSent=-100;overviewRequested=false;sessionId=ready.session;
    if(preserveRTC){
      for(const track of rtc.current?.stream?.getAudioTracks?.()||[])lateRecordingReleases.push(recordRTCTrack(track,true));
      if(rtcOutputOwner?.track)lateRecordingReleases.push(recordRTCTrack(rtcOutputOwner.track));
    }else if(rtcOwnsAudio()){
      const cameraTrack=ready.rtc?.sessionConfig?.videoEnabled?stream?.getVideoTracks?.()[0]:null;
      if(document.hidden){rtc.session={id:sessionId,config:ready.rtc?.sessionConfig,opening:ready.rtc?.opening,cameraTrack};rtc.pause();}
      else void rtc.start(sessionId,ready.rtc?.sessionConfig,rtcPrepared,ready.rtc?.opening,cameraTrack);
      rtcPrepared=null;
    }else{void voice.setHidden(document.hidden);void voice.start();}
    if(!omni){
    worker=new Worker('/static/archive-worker.js');
    worker.postMessage({type:'init',transport:ready.transport,lean:location.protocol==='https:',masks:[]});
    worker.onmessage=({data:m})=>{
      if(!active)return;
      if(m.type==='ack'){pending=Math.max(0,pending-1);return;}
      if(m.type==='preview'){
        let data=m.data;if(m.objects){const joined=new Uint8Array(data.byteLength+m.objects.byteLength);joined.set(new Uint8Array(data));joined.set(new Uint8Array(m.objects),data.byteLength);data=joined.buffer;}
        packet({quality:'preview',t:m.t,frame_id:`p:${m.t}`,roi:m.roi,objects_bytes:m.objects?.byteLength||0},data);
      }
      if(m.type==='overview')packet({quality:'overview',t:m.t,frame_id:`o:${m.t}`},m.data);
      if(m.type==='detail')packet({quality:'detail',t:m.t,request_id:m.request_id,frame_id:`d:${m.t}`},m.data);
      if(m.type==='detail.done')send({type:'detail.done',request_id:m.request_id});
      if(m.type==='error')notice(m.message);
      if(m.type==='stats')$('cache').textContent=`本机 ${m.width}×${m.height} · ${m.effective_fps.toFixed(1)} fps ${m.mode==='webcodecs'?'H.264':'JPEG 回退'} · 推理缓存 ${m.seconds.toFixed(0)} 秒 / ${(m.bytes/1048576).toFixed(1)} MB`;
    };
    worker.onerror=()=>{notice('客户端缓存发生故障，已停止。');void stop('archive_error');};
    }else{
      $('manual').open=true;
      $('cache').textContent=ready.rtc?.sessionConfig?.videoEnabled
        ? '麦麦相机问答 · 步骤由口头或按钮确认'
        : '步骤由口头或按钮确认';
    }
    $('empty').style.display='none';$('liveBadge').textContent='● 正在观察';$('stop').disabled=false;
    $('source').disabled=true;$('pours').disabled=true;$('saveData').disabled=true;$('uploadData').disabled=true;
    $('events').replaceChildren();notice('');
    await video.play();
    const startupAudio=await waitForStartupAudio(audioContext,()=>active&&own===generation);
    if(!startupAudio||!active||own!==generation)return;
    recording?.log('audio.startup_ready',{...startupAudio,source_time:sourceTime()});
    const greetingTime=sourceTime();
    // Queue the local welcome before the first clock can trigger its server copy.
    if(!rtcOwnsAudio()&&speechCatalog.start){const event={kind:'speech',key:'start',text:speechCatalog.start.text,t:greetingTime,phase:'acquire',priority:2,payload:{}};appendEvent(event);receiveSpeech({event,audio:speechCatalog.start,expires_at:greetingTime+8});}
    else void playNext();
    send({type:'clock',t:sourceTime()});
    const capture=(_,metadata)=>{
      if(!active)return;callback=video.requestVideoFrameCallback(capture);
      const t=sourceKind==='camera'?sourceTime():metadata.mediaTime;
      if(choosingBean || document.hidden || connectionInterrupted || pending>=2 || t-lastCapture<1/15-.002 || video.readyState<2)return;
      lastCapture=t;const frame=new VideoFrame(video,{timestamp:Math.round(t*1e6)});pending++;
      worker.postMessage({type:'frame',frame,t},[frame]);
    };
    if(!omni){
      if(!video.requestVideoFrameCallback || !window.VideoFrame)throw Error('请使用支持 WebCodecs 的 Chrome 浏览器。');
      callback=video.requestVideoFrameCallback(capture);
    }
    clockTimer=setInterval(()=>{const t=sourceTime();if(performance.now()-lastHeartbeat>4000){lastHeartbeat=performance.now();send({type:'ping'});}if(framePending&&performance.now()-framePending.sent>5000){framePending=null;notice('画面确认延迟，正在重新发送最新画面。');}if(t-lastClockSent>=.25){lastClockSent=t;send({type:'clock',t});}localTimers();flushFrames();},100);
    video.onended=()=>{recording?.log('source.ended',{source_time:video.currentTime});notice('原视频已结束；停止助手后会完成本机保存。');};
    await refreshRecordings();
}
function syncExperienceBean(bean,meta={}){
  const revision=meta.revision??meta.bean_selection_revision;
  if(!active||!bean||typeof bean.id!=='string'||typeof bean.name!=='string'||
     !Number.isInteger(revision)||revision<beanSelectionRevision)return false;
  if(authoritativeBean&&revision===beanSelectionRevision&&bean.id!==authoritativeBean.id)return false;
  if(![...$('beanOptions').querySelectorAll('button')].some(button=>button.dataset.beanId===bean.id))return false;
  beanSelectionRevision=revision;authoritativeBean=bean;
  selectedBeanId=bean.id;$('beanSelection').textContent='已选 '+bean.name;
  renderBeanSelection();
  return true;
}
function acceptExperienceBean(bean,meta={}){
  if(active&&(!choosingBean||beanActivation)){syncExperienceBean(bean,meta);return;}
  if(!active||!choosingBean||beanActivation||!bean||typeof bean.id!=='string'||typeof bean.name!=='string')return;
  const option=[...$('beanOptions').querySelectorAll('button')].find(button=>button.dataset.beanId===bean.id);
  if(!option)return;
  const own=generation;
  const source=meta?.source||(globalThis._pageChoseBean?'page':'voice');
  globalThis._pageChoseBean=false;
  beanSelectionRevision=Number.isInteger(meta.revision??meta.bean_selection_revision)?(meta.revision??meta.bean_selection_revision):0;authoritativeBean=bean;
  selectedBeanId=bean.id;beanSelectedAt=performance.now();brewTimingSent=false;$('brewElapsed').hidden=true;
  $('beanSelection').textContent='已选 '+bean.name;
  rtc.noteBeanSelected?.({bean,session:sessionId,source,opening:meta.opening,
    covers_action:meta?.covers_action??(source==='voice'?'place_dripper':null)});
  beanActivation=(async()=>{
    try{
      notice('已选 '+bean.name+'，正在打开画面…');
      if(!experienceReady?.rtc?.sessionConfig?.videoEnabled)await prepareBrewSource(own);
      if(!active||own!==generation)return;
      await beginBrewMedia(experienceReady,own,experienceStartedAt,true);
    }catch(error){if(own===generation){notice(error.message);await stop('camera_failed');}}
    finally{if(own===generation){beanActivation=null;renderBeanSelection();}}
  })();
  renderBeanSelection();
}
async function start(){
  if(guidePreview||active||starting||stopping||uploading||deleting)return;await booted;
  if(guidePreview||active||starting||stopping||uploading||deleting)return;
  if(!identity){location.replace(stageLive?'/login?view=stage':'/login');return;}
  if(stageLive&&!stageLive.ready()){notice('正在准备小熊舞台，请稍候再开启。');return;}
  voiceTransport=rtcSettings?.enabled===true?'rtc':'legacy';
  const experience=rtcOwnsAudio()&&rtcSettings?.voiceBeanSelection===true&&!selectedBeanId;
  if($('source').value==='file'&&!$('file').files[0]){notice('请先选择一个本地视频。');return;}
  if(!selectedBeanId&&!experience){
    const first=$('beanOptions').querySelector('button:not(:disabled)');
    notice(first?'请选择一款咖啡豆，选好后即可开始体验。':'咖啡豆列表尚未加载，请刷新页面重试。');
    first?.focus();return;
  }
  beanSelectionRevision=0;beanChangeAllowed=false;authoritativeBean=null;
  starting=true;renderBeanSelection();const own=++generation,clickedAt=performance.now();
  guide?.prepareStageForStart?.();
  rtcPrepared=rtcOwnsAudio()?rtc.prepare():null;
  $('saveData').disabled=true;$('recordMic').disabled=true;
  $('start').disabled=true;$('stop').disabled=false;notice(experience?'正在连接小熊咖啡师…':'正在准备画面与客户端缓存…');
  sourceKind=$('source').value;
  let transport=null,ownedStream=null,mediaTask=null,transportTask=null;
  const abandon=()=>{
    transport?.close?.();if(ws===transport)ws=null;
    if(ownedStream&&stream===ownedStream){ownedStream.getTracks().forEach(t=>t.stop());stream=null;video.srcObject=null;}
  };
  try{
    await prepareAudio();
    if(own!==generation)return;
    mediaTask=(async()=>{
      if(experience && !(rtcSettings?.provider==='omni' && sourceKind==='camera'))return;
      if($('saveData').checked&&!library)library=await RecordingLibrary.open(identity.username);
      if(own!==generation)return;
      await prepareBrewSource(own);
      if(own===generation)ownedStream=stream;
    })();
    transportTask=(async()=>{
      const opened=createLiveTransport();
      let settle=()=>{};
      const close=opened.close?.bind(opened);
      if(close)opened.close=()=>{settle();close();};
      if(own!==generation){opened.close?.();return;}
      transport=opened;ws=opened;
      const current=()=>own===generation&&ws===transport;
      return await new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(Error('连接超时，请重新开始。')),18000);
        let settled=false;
        const done=(fn,value)=>{if(settled)return;settled=true;clearTimeout(timeout);settle=()=>{};fn(value);};
        settle=()=>done(reject,Error('cancelled'));
        transport.onopen=()=>{if(!current()){done(reject,Error('cancelled'));return;}transport.send(JSON.stringify({type:'start',csrf:identity.csrf,bean_id:selectedBeanId,pours:stageLive?3:Number($('pours').value),save_recording:$('saveData').checked,source:sourceKind,...(stageLive?{stage_live:true}:{}),...(experience?{experience:true}:{}),...(rtcOwnsAudio()?{voice_transport:'rtc'}:{})}));};
        transport.onerror=()=>done(reject,Error('连接失败，登录可能已过期。请刷新页面。'));
        transport.onclose=()=>done(reject,Error('连接已关闭，请重新登录后再试。'));
        let bound=false;
        transport.onmessage=({data})=>{if(!current())return;const m=JSON.parse(data);if(m.type==='ready'){if(bound){handle(m);return;}bound=true;epoch=m.epoch;done(resolve,m);}else if(m.type==='error'&&!bound)done(reject,Error(m.text));else handle(m);};
      });
    })();
    const ready=(await Promise.all([mediaTask,transportTask]))[1];
    if(own!==generation||!ready){abandon();return;}
    voiceTransport=ready.voice_transport==='rtc'?'rtc':'legacy';
    if(!rtcOwnsAudio()){rtc.stop();rtcPrepared=null;voice.configure(legacyVoiceConfig);}else voice.stop();
    bindExperienceTransport(transport,own);
    if(experience){
      const omni=rtcSettings?.provider==='omni';
      active=true;choosingBean=true;globalThis._pageChoseBean=false;experienceStartedAt=clickedAt;experienceReady=ready;
      sessionId=ready.session;epoch=ready.epoch;currentState={};connectionInterrupted=false;
      guide?.setStageState?.({phase:'choose_bean',choosing_bean:true},{active:true});
      $('beanSelection').textContent=omni?'等待语音选豆':'小熊正在听你选豆';$('liveBadge').textContent='● 语音选豆';
      $('phase').textContent='语音选豆';$('message').textContent=omni?'听完小熊问候后说出豆名，也可以点选豆卡。':'告诉小熊今天想喝哪支咖啡豆，也可以点选豆卡。';
      $('source').disabled=true;$('pours').disabled=true;$('uploadData').disabled=true;
      clockTimer=setInterval(()=>{if(active&&choosingBean)send({type:'ping'});},4000);
      const cameraTrack=ready.rtc?.sessionConfig?.videoEnabled?stream?.getVideoTracks?.()[0]:null;
      if(cameraTrack){
        $('empty').style.display='none';
        await video.play();
        if(own!==generation){abandon();return;}
      }
      if(document.hidden){rtc.session={id:sessionId,config:ready.rtc?.sessionConfig,opening:ready.rtc?.opening,cameraTrack};rtc.pause();}
      else void rtc.start(sessionId,ready.rtc?.sessionConfig,rtcPrepared,ready.rtc?.opening,cameraTrack);
      rtcPrepared=null;starting=false;renderBeanSelection();
      if(ready.bean)acceptExperienceBean(ready.bean);
      notice(omni
        ? '小熊会先问你想喝什么咖啡。听完后直接说“我选云南”就好，无需唤醒词。选豆后用口头或按钮确认每一步。'
        : '可以直接说豆名，例如“我想喝云南这支”。');
      return;
    }
    await beginBrewMedia(ready,own,clickedAt);
  }catch(error){
    const drained=Promise.allSettled([mediaTask,transportTask].filter(Boolean));
    if(own===generation && error?.message!=='cancelled'){notice(error.message);await stop('start_failed');}
    await drained;
    if(own!==generation)abandon();
  }
  finally{if(own===generation){starting=false;renderBeanSelection();if(!active){$('saveData').disabled=false;$('recordMic').disabled=!$('saveData').checked;}}}
}

function applyCupRestart(m){
  if(!active)return;
  if(Number.isInteger(m.revision)&&m.revision<beanSelectionRevision)return;
  if(Number.isInteger(m.revision))beanSelectionRevision=m.revision;
  currentState={};heard.clear();displayed.clear();
  beanSelectedAt=m.bean?performance.now():null;brewTimingSent=false;$('brewElapsed').hidden=true;
  if(m.choosing_bean||!m.bean){
    choosingBean=true;authoritativeBean=null;selectedBeanId='';
    $('beanSelection').textContent='等待语音选豆';$('liveBadge').textContent='● 语音选豆';
    $('phase').textContent='语音选豆';$('message').textContent='请说出想喝的豆名，也可以点选豆卡。';
    guide?.setStageState?.({phase:'choose_bean',choosing_bean:true},{active:true});
    renderBeanSelection();renderProgress(sourceTime());
    return;
  }
  choosingBean=false;authoritativeBean=m.bean;selectedBeanId=m.bean.id;
  $('beanSelection').textContent='已选 '+m.bean.name;
  guide?.update?.({phase:'acquire',choosing_bean:false,bean_id:m.bean.id},{active:true,interrupted:connectionInterrupted});
  renderBeanSelection();
  if(typeof reportBeanCard==='function')reportBeanCard(m.bean, m.revision);
  renderProgress(sourceTime());
}
function handle(m){
  if(m.type==='rtc_user_caption'&&active&&m.session===sessionId&&m.epoch===epoch&&rtcOwnsAudio()){rtc.callbackCaption(m);return;}
  if(m.type==='cup_restarted'){applyCupRestart(m);return;}
  if(m.type==='stage_demo'){guide?.demonstrateStage?.(m.stage_id, m);return;}
  if(m.type==='bean_selected'){acceptExperienceBean(m.bean,m);return;}
  if(m.type==='ready'&&m.resumed){epoch=m.epoch;sessionId=m.session;connectionInterrupted=false;currentState.connection_gap=true;guide?.update(currentState,{active});void voice.sync();framePending=null;latestPreview=null;latestOverview=null;lastOverviewSent=-100;overviewRequested=false;if(choosingBean){currentState.connection_gap=false;if(!document.hidden)void rtc.resume();}else{send({type:'clock',t:sourceTime()});$('manual').open=true;}return;}
  if(m.type==='frame.ack'&&m.session===sessionId&&framePending?.id===m.frame_id){framePending=null;flushFrames();return;}
  if(m.type==='roi'){latestRoi=m;worker?.postMessage(m);drawRoi();flushFrames();}
  if(m.type==='state'){state(m.state);$('network').textContent=`上传低清帧 ${m.stats.previews} · 按需补取 ${m.stats.details} · ${(m.stats.bytes/1048576).toFixed(2)} MB`;}
  if(m.type==='event'&&(!liveGuide||m.event.kind!=='speech'))appendEvent(m.event);
  if(m.type==='speech')receiveSpeech(m);
  if(m.type==='rtc_guidance'&&rtcOwnsAudio())rtc.offerGuidance(m.guidance);
  if(m.type==='detail.request')worker?.postMessage({type:'fetch',request:m});
  if(m.type==='notice'||m.type==='error'){if(m.code==='resume_confirm')$('manual').open=true;recording?.log('server.notice',{message:m.text,code:m.code});notice(m.text);}
}
async function stop(reason='user_stop'){
  if(stopping)return stopping;
  stopping=(async()=>{
    ++generation;active=false;starting=false;choosingBean=false;beanActivation=null;experienceReady=null;experienceStartedAt=null;
    lateRecordingReleases.splice(0).forEach(release=>release?.());
    guide?.setLipFrame52?.(null);guide?.stop();guide?.update({}, {active:false});framePending=null;latestPreview=null;latestOverview=null;connectionInterrupted=false;$('start').disabled=true;
    voice.stop();rtc.stop();rtcPrepared=null;
    if(callback!==undefined)video.cancelVideoFrameCallback?.(callback);
    clearInterval(clockTimer);haltPlaying('stopped');retainQueue(()=>false);
    send({type:'stop',...(completedBrewTiming?{brew_timing:completedBrewTiming}:{})});ws?.close();ws=null;
    worker?.postMessage({type:'close'});worker?.terminate();worker=null;
    const saved=recording;recording=null;
    const saving=saved?.stop(reason);
    video.pause();stream?.getTracks().forEach(t=>t.stop());stream=null;video.srcObject=null;
    if(objectURL){URL.revokeObjectURL(objectURL);objectURL=null;}
    if(saving) {
      $('recordingStatus').textContent='正在完成本机保存…';
      try {const result=await saving;$('recordingStatus').textContent=`已保存到本机浏览器 · ${result.name}`;}
      catch(error){notice('部分录制未能完整写入，请保留此网址，已有片段可在下次打开时恢复。');}
    }
    if(audioContext?.state==='running')await audioContext.suspend();
    $('liveBadge').textContent='已停止';$('stop').disabled=true;
    $('source').disabled=false;$('pours').disabled=false;$('saveData').disabled=false;
    $('recordMic').disabled=!$('saveData').checked;
    $('cache').textContent='推理缓存已释放，已保存的录制继续保留';await refreshRecordings();
  })();
  try {await stopping;}finally{stopping=null;selectedBeanId=null;beanSelectedAt=null;beanSelectionRevision=0;beanChangeAllowed=false;authoritativeBean=null;brewTimingSent=false;completedBrewTiming=null;$('beanSelection').textContent='请选择下一杯的咖啡豆';if(stageLive&&!document.hidden&&!['page_closed','logout'].includes(reason))guide?.setStageState?.({phase:'choose_bean',choosing_bean:true},{active:true});renderBeanSelection();}
}
function button(label,handler) {
  const element=document.createElement('button');element.textContent=label;element.disabled=active||starting||uploading||deleting;
  element.onclick=async()=>{try{await handler();}catch(error){$('uploadStatus').textContent=error.message;}};return element;
}
async function deleteRecording(record) {
  if(active||starting||stopping||uploading||deleting||!library)return;
  if(!window.confirm(`删除本机记录「${record.name}」？\n删除后无法恢复；已上传的服务器副本不受影响。`))return;
  const selection=new Map([...document.querySelectorAll('#recordings input')].map(el=>[el.dataset.recordId,el.checked]));
  deleting=true;$('start').disabled=true;$('uploadData').disabled=true;
  try {
    await refreshRecordings();
    if(previewRecordId===record.record_id) {
      const player=$('recordingPlayback');player.pause();player.removeAttribute('src');player.load();player.hidden=true;
      if(previewURL)URL.revokeObjectURL(previewURL);
      previewURL=null;previewRecordId=null;
    }
    await library.remove(record.record_id);
    $('uploadStatus').textContent=`已删除本机记录：${record.name}`;
  } finally {
    deleting=false;await refreshRecordings();
    for(const el of document.querySelectorAll('#recordings input'))if(selection.has(el.dataset.recordId))el.checked=selection.get(el.dataset.recordId);
    renderBeanSelection();
  }
}
async function refreshRecordings() {
  if(!library)return;
  const records=await library.list(),list=$('recordings');list.replaceChildren();
  for(const record of records) {
    const row=document.createElement('div');row.className='recording-row';
    const check=document.createElement('input');check.type='checkbox';check.dataset.recordId=record.record_id;
    check.setAttribute('aria-label','选择录制 '+record.name);
    check.checked=!record.uploaded && record.record_id!==library.activeId;check.disabled=active||starting||uploading||deleting;
    const body=document.createElement('div'),title=document.createElement('strong'),meta=document.createElement('small');
    title.textContent=record.name;
    meta.dataset.recordingInfo=record.record_id;
    const status=record.record_id===library.activeId?'录制中':record.interrupted?'中断记录，可恢复':record.uploaded?'已上传，仍保留本机备份':'仅保存在本机';
    meta.textContent=`${(record.total_bytes/1048576).toFixed(1)} MB · ${Math.round(record.duration_seconds||0)} 秒 · ${status}`;
    body.append(title,meta);row.append(check,body);
    row.append(button('播放',async()=>{const {blob}=await library.load(record.record_id);if(previewURL)URL.revokeObjectURL(previewURL);previewURL=URL.createObjectURL(blob);previewRecordId=record.record_id;$('recordingPlayback').src=previewURL;$('recordingPlayback').hidden=false;await $('recordingPlayback').play();}));
    row.append(button('下载备份',()=>library.download(record.record_id)));
    const remove=button('删除',()=>deleteRecording(record));remove.className='delete-recording';remove.setAttribute('aria-label','删除本机记录 '+record.name);row.append(remove);
    list.append(row);
  }
  if(!records.length)list.textContent='还没有本机录制。停止助手后，保存的记录会显示在这里。';
  $('uploadData').disabled=active||starting||uploading||deleting||!records.length;
}
async function uploadSelected() {
  if(active||starting||stopping||uploading||deleting||!library)return;
  const ids=[...document.querySelectorAll('#recordings input:checked')].map(x=>x.dataset.recordId);
  if(!ids.length){$('uploadStatus').textContent='请先勾选需要上传的记录。';return;}
  uploading=true;$('uploadData').disabled=true;$('start').disabled=true;
  try {
    for(let i=0;i<ids.length;i++){
      $('uploadStatus').textContent=`正在上传第 ${i+1} / ${ids.length} 条…`;
      const result=await library.upload(ids[i],api,(done,total)=>{$('uploadStatus').textContent=`第 ${i+1} / ${ids.length} 条 · ${Math.round(done/total*100)}%`;});
      $('uploadStatus').textContent=`已保存到服务器：${result.saved_location}`;
    }
  } catch(error){$('uploadStatus').textContent=`上传未完成，本机数据仍保留，可重试续传。${error.message}`;}
  finally{uploading=false;renderBeanSelection();await refreshRecordings();}
}
$('start').onclick=()=>stageLive?.needsRecovery()?rtc.toggleMute():start();$('stop').onclick=()=>stop();$('uploadData').onclick=uploadSelected;
$('voiceMute').onclick=()=>{if(rtcOwnsAudio()){const muting=!rtc.muted&&!!rtc.current?.client&&['connected','speaking','muted'].includes(rtc.status);void rtc.toggleMute();if(muting)guide?.setLipFrame52?.(null);}else void voice.toggleMute();};
$('saveData').onchange=()=>{$('recordMic').disabled=!$('saveData').checked;};
$('source').onchange=()=>{$('file').hidden=$('source').value!=='file';};
$('logout').onclick=async()=>{await stop('logout');try{await api('/api/auth/logout',{method:'POST',json:{}});}finally{location.replace('/login');}};
document.querySelectorAll('[data-action]').forEach(element=>element.onclick=()=>{if(active&&!choosingBean){recording?.log('manual',{action:element.dataset.action});send({type:'manual',action:element.dataset.action});}else notice('请先开启助手。');});
window.addEventListener('pagehide',()=>previewVoice.close());
document.addEventListener('visibilitychange',()=>{if(document.hidden)guide?.pauseMotion?.();if(guidePreview){if(document.hidden)previewVoice.close();return;}if(document.hidden)recording?.flush();if(rtcOwnsAudio()){if(document.hidden)rtc.pause();else if(active&&!connectionInterrupted){rtcResumeClock=sourceTime();if(choosingBean){rtcResumeClock=null;void rtc.resume();}else send({type:'clock',t:rtcResumeClock});}}else void voice.setHidden(document.hidden);});
window.addEventListener('beforeunload',event=>{if(recording){event.preventDefault();event.returnValue='';}});
window.addEventListener('pagehide',()=>{recording?.flush();void stop('page_closed');});
let selectingRoi=false,dragStart=null,dragBox=null;
const picker=$('roiPicker');
function videoRect(){
  const width=video.clientWidth,height=video.clientHeight,ratio=Math.min(width/(video.videoWidth||1),height/(video.videoHeight||1));
  const w=video.videoWidth*ratio,h=video.videoHeight*ratio;return {x:(width-w)/2,y:(height-h)/2,w,h};
}
function drawRoi(){
  picker.width=video.clientWidth;picker.height=video.clientHeight;
  const ctx=picker.getContext('2d'),r=videoRect(),box=dragBox||latestRoi?.box;
  ctx.clearRect(0,0,picker.width,picker.height);if(!box||!r.w)return;
  const [x,y,w,h]=box;ctx.strokeStyle='#c6e6b9';ctx.lineWidth=2;ctx.setLineDash(selectingRoi?[]:[6,4]);
  ctx.strokeRect(r.x+x*r.w,r.y+y*r.h,w*r.w,h*r.h);
}
function roiPoint(e){const r=videoRect(),b=picker.getBoundingClientRect();return [Math.max(0,Math.min(1,(e.clientX-b.left-r.x)/r.w)),Math.max(0,Math.min(1,(e.clientY-b.top-r.y)/r.h))];}
$('chooseRoi').onclick=()=>{if(!active)return;selectingRoi=!selectingRoi;picker.style.pointerEvents=selectingRoi?'auto':'none';notice(selectingRoi?'在画面上拖一个框，包含分享壶、滤杯和上方操作空间。':'');};
$('autoRoi').onclick=()=>{selectingRoi=false;dragBox=null;picker.style.pointerEvents='none';send({type:'roi.manual',box:null});notice('已恢复自动寻找冲煮区域。');};
picker.onpointerdown=e=>{if(!selectingRoi)return;dragStart=roiPoint(e);picker.setPointerCapture(e.pointerId);};
picker.onpointermove=e=>{if(!dragStart)return;const p=roiPoint(e);dragBox=[Math.min(p[0],dragStart[0]),Math.min(p[1],dragStart[1]),Math.abs(p[0]-dragStart[0]),Math.abs(p[1]-dragStart[1])];drawRoi();};
picker.onpointerup=()=>{if(dragBox&&dragBox[2]>.05&&dragBox[3]>.05)send({type:'roi.manual',box:dragBox});dragStart=null;dragBox=null;selectingRoi=false;picker.style.pointerEvents='none';notice('');};
window.addEventListener('resize',drawRoi);
