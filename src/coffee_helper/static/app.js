let selectedBeanId=null,beanSelectedAt=null,brewTimingSent=false,completedBrewTiming=null;
let beanSelectionRevision=0,beanChangeAllowed=false,authoritativeBean=null,lastBeanCardReceipt=null;
let choosingBean=false,beanActivation=null,experienceStartedAt=null,experienceReady=null,lateRecordingReleases=[];
const beansById=new Map();
function resolveBean(bean){return bean&&typeof bean.id==='string'&&beansById.has(bean.id)?{...beansById.get(bean.id),...bean}:bean;}
import {createBrewGuide} from './brew-guide.js';
import {completionTiming} from './brew-timing.js';
import {RecordingLibrary} from './recording.js';
import {HttpTransport} from './http-transport.js';
import {RTCVoice, monitorMicrophone} from './rtc-voice.js';
import {createStageLiveView} from './stage-live.js';
import {normalizedVisualFocus, restoreStageVisualFocus, saveStageVisualFocus} from './visual-focus.js';
const $=id=>document.getElementById(id),video=$('video');
const stageLive=createStageLiveView(document,location);
let manualRoi=null,cameraHardwareZoomActive=false;
const DEFAULT_CAMERA_ZOOM=2;
const DEFAULT_DIGITAL_ZOOM_ROI=[0.25,0.25,0.5,0.5];
let guide,liveGuide=false;
let ws,worker,stream,active=false,starting=false,epoch=0,pending=0,callback,clockTimer,sourceKind,startAt,lastCapture=-1;
let currentState={},objectURL=null,generation=0,audioContext,audioBus,audioDestination,zeroSource;
let displayed=new Set(),latestRoi=null,lastClockSent=-1;
let framePending=null,latestPreview=null,latestOverview=null,lastOverviewSent=-100,overviewRequested=false,sessionId=null;
let identity,library,recording=null,stopping=null,restartingCup=false,uploading=false,deleting=false,previewURL=null,previewRecordId=null;
let lastStateReceived=0,connectionInterrupted=false,lastHeartbeat=0;
const visualAlertTerminals=new Set();
let rtcSettings=null,voiceTransport='rtc',rtcPrepared=null,rtcResumeClock=null;
function rtcOwnsAudio(){return voiceTransport==='rtc'&&rtcSettings?.provider==='omni';}
function createLiveTransport(){
  return new HttpTransport(identity.csrf);
}
// The Omni analysis track is model audio before the speaker, not a physical-speaker recording.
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
  onReplyEvent:event=>{
    if(!active||!stageLive||typeof event?.text!=='string'||!event.text.trim())return;
    const text=event.text.trim();
    if(event.type!=='coffee.reply.pending'){
      $('voiceAnswer').textContent=text;
      guide?.highlightFromText?.(text);
    }
    recording?.log('voice.backend_status',{event_type:event.type,turn:event.turn??event.coffee_turn,text});
  },
  onLipFrame:event=>guide?.setLipFrame52?.(event?.blendshapes ?? null),
  onPlayback:event=>{
    if(event.type==='start')cancelFallback();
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
    if(active&&!connectionInterrupted){
      if(choosingBean){void rtc.resume();return;}
      rtcResumeClock=sourceTime();send({type:'clock',t:rtcResumeClock});
    }
  },
  onCaption:({role,text,clear,clearAnswer})=>{
    if(!rtcOwnsAudio())return;
    if(clear)$('voiceQuestion').textContent='';
    if(clear||clearAnswer)$('voiceAnswer').textContent='';
    if(role==='user')$('voiceQuestion').textContent=text;
    if(role==='assistant'){$('voiceAnswer').textContent=text;guide?.highlightFromText?.(text);}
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
    guide?.setVoiceStatus?.(status);
    $('voiceStatus').textContent=text;$('voiceBarista').dataset.status=status;
    $('voiceMute').disabled=!active||!rtc.available()||['idle','connecting','stopping'].includes(status);
    $('voiceMute').textContent=reconnect?'重连语音':muted?'开启麦克风':'静音麦克风';
    $('voiceMute').setAttribute('aria-pressed',String(!!muted));
  },
});
// Restore the locally selected brewing workspace before RTC creates its Omni
// client, so even the first real camera frame is cropped for visual inference.
// Recording continues to read the original page video element below.
if(stageLive)manualRoi=restoreStageVisualFocus(rtc);
function notice(text){if(stageLive)stageLive.notice(text);else $('notice').textContent=text;}
function sourceTime(){if(choosingBean)return 0;return sourceKind==='camera'?(performance.now()-startAt)/1000:video.currentTime;}
function send(value){if(ws?.readyState===WebSocket.OPEN)ws.send(JSON.stringify(value));}
function speechId(event){if(event.payload?.visual_alert_id)return event.payload.visual_alert_id;return event.key==='start'?'start':`${event.key}:${event.payload?.timer_deadline??event.t}`;}
async function api(path,options={}) {
  const headers={...options.headers};if(identity?.csrf)headers['X-CSRF-Token']=identity.csrf;
  let body=options.body;if(options.json!==undefined){headers['Content-Type']='application/json';body=JSON.stringify(options.json);}
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),options.timeout??60000);
  const abort=()=>controller.abort();options.signal?.addEventListener('abort',abort,{once:true});
  if(options.signal?.aborted)abort();
  let response,data;
  try {
    response=await fetch(path,{method:options.method||'GET',headers,body,credentials:'same-origin',signal:controller.signal,
      ...(options.cache?{cache:options.cache}:{}),...(options.keepalive?{keepalive:true}:{})});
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
  $('start').disabled=!identity||active||starting||!!stopping||restartingCup||uploading||deleting;
  stageLive?.render({canStart:!!identity&&!stopping&&!restartingCup&&!uploading&&!deleting,active,starting,choosingBean,
    restarting:restartingCup,stopping:Boolean(stopping),
    workflowPaused:currentState.omni_workflow_paused===true});
  stageLive?.progress(choosingBean ? null : currentState);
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
  beansById.clear();
  for(const bean of beans){
    beansById.set(bean.id,bean);
    const button=document.createElement('button');
    button.type='button';button.className='bean-option';button.dataset.beanId=bean.id;
    const clean=value=>typeof value==='string'?value.trim():'';
    const productName=clean(bean.productName);
    const shortName=clean(bean.name);
    const title=document.createElement('strong');title.textContent=productName||shortName;
    const flavorText=Array.isArray(bean.tastingNotes)?bean.tastingNotes.map(clean).filter(Boolean).join(' · '):'';
    const subtitleParts=[productName&&shortName&&productName!==shortName?shortName:'',flavorText].filter(Boolean);
    const notes=document.createElement('span');notes.className='bean-card-notes';
    if(subtitleParts.length)notes.textContent=subtitleParts.length>1?`${subtitleParts[0]}｜${subtitleParts[1]}`:'风味｜'+subtitleParts[0];
    button.append(title,...(subtitleParts.length?[notes]:[]));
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
  $('start').disabled=true;
  const guideReady=createBrewGuide().then(value=>{guide=value;}).catch(error=>notice(error.message));
  try {
    identity=await api('/api/auth/me');$('account').textContent=identity.username;await loadBeans();
    await api('/api/voice/config').then(config=>{
      liveGuide=config.live_guide===true;
      rtcSettings=config.rtc?.provider==='omni'?config.rtc:null;
      voiceTransport=rtcSettings?.enabled===true?'rtc':'off';
      if(rtcOwnsAudio()){rtc.configure(rtcSettings);rtc.show('idle');}
      else notice('实时语音未配置。');
      if(liveGuide) $('guideVoiceHelp').textContent='开始后，老师会主动打招呼。你可以直接问手冲、器具、风味和本次配方。';
    }).catch(()=>notice('暂时无法读取语音配置。'));
    library=await RecordingLibrary.open(identity.username);await refreshRecordings();
  } catch(error) {
    if(error.status===401){location.replace(stageLive?'/login?view=stage':'/login');return;}
    notice(error.message+' 若暂不保存，可关闭“保存音视频数据”。');
  }
  await guideReady;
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
function localTimers(){
  if(!active||choosingBean)return;
  const timer=currentState.timer,t=sourceTime();
  renderProgress(t);
  if(timer && currentState.phase==='wait' && !connectionInterrupted && !currentState.connection_gap)guide?.updateCountdown?.(Math.max(0,timer.deadline-t));
  if(connectionInterrupted||currentState.connection_gap)return;
  if(timer)$('timer').innerHTML=Math.ceil(Math.max(0,timer.deadline-t))+'<small>秒</small>';
}
let fallbackSpeech = null;
const spokenFallbacks = new Set();
function cancelFallback() {
  if (fallbackSpeech) {
    clearTimeout(fallbackSpeech.timeout);
    if (fallbackSpeech.started) window.speechSynthesis?.cancel();
  }
  fallbackSpeech = null;
}
function speakFallback(message) {
  if (message.session !== sessionId || message.epoch !== epoch || message.phase !== currentState.phase ||
      spokenFallbacks.has(message.id) || !window.speechSynthesis) return;
  cancelFallback();
  const speech = new SpeechSynthesisUtterance(message.text);
  speech.lang = 'zh-CN';
  spokenFallbacks.add(message.id);
  fallbackSpeech = {speech, phase: message.phase};
  speech.onend = speech.onerror = () => {
    if (fallbackSpeech?.speech === speech) fallbackSpeech = null;
  };
  const reminder = fallbackSpeech;
  reminder.timeout = setTimeout(() => {
    if (fallbackSpeech !== reminder || !active || currentState.phase !== reminder.phase) return;
    reminder.started = true;
    window.speechSynthesis.speak(speech);
  }, 2500);
}
function state(value){
  if (fallbackSpeech && value.phase !== fallbackSpeech.phase) cancelFallback();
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
      stageLive?.progress(null);
      guide?.setStageState?.(value,{active,interrupted:connectionInterrupted});
      if(rtcOwnsAudio()&&rtc.status==='paused'&&!connectionInterrupted&&!value.connection_gap)void rtc.resume();
      $('phase').textContent='语音选豆';$('timer').innerHTML='—<small>秒</small>';
      $('message').textContent='告诉小熊你想喝哪支咖啡豆，也可以点选豆卡。';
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
  currentState=value;renderBeanSelection();if(rtcOwnsAudio()){if(active&&!connectionInterrupted&&!value.connection_gap&&rtc.status==='paused'&&(rtcResumeClock===null||value.clock>=rtcResumeClock-.02)){rtcResumeClock=null;void rtc.resume();}rtc.offerProgress(value.rtc_progress);rtc.flushGuidance();}guide?.update(value,{active,interrupted:connectionInterrupted||value.omni_workflow_paused===true});lastStateReceived=performance.now();$('phase').textContent=value.label;renderProgress(sourceTime());
  $('timer').innerHTML=(value.remaining===null?'—':Math.ceil(value.remaining))+'<small>秒</small>';
  $('pourCount').textContent=`已观察注水 ${value.pours} / ${value.target_pours} 次`;
  $('steps').lastElementChild.textContent=value.target_pours>2?'后续注水 / 滴滤':'第二次注水 / 滴滤';
  const phaseIndex={dripper:0,paper:1,rinse:2,discard_rinse:2,grounds:4,first_pour:5,pouring:value.pours===1?5:6,wait:5,intermediate_wait:6,next_pour:6,drawdown:6,done:6}[value.phase];
  [...$('steps').children].forEach((li,i)=>li.classList.toggle('active',i===phaseIndex));
}
const pendingLabels={paper_checked:'请检查滤纸主要纸面已润湿并撑开',next_ready:'请确认水面已下降'};
function renderProgress(t){
  if(rtcOwnsAudio())rtc.show(rtc.status);else $('voiceMute').disabled=true;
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
  else if(choosingBean)$('liveBadge').textContent='● 语音选豆';
  else if(currentState.visual_source==='omni_resident'){
    const age=currentState.observation_age;
    $('liveBadge').textContent=currentState.phase==='done'?'● 冲煮完成'
      :currentState.omni_workflow_paused?'● 视觉引导已暂停'
      :!Number.isFinite(age)?'● 等待摄像头确认'
      :age>7?'● 画面更新较慢，请保持器具可见':'● 摄像头识别中';
  }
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
}
async function preferredCameraConstraints(){
    return {width:{ideal:1920,max:1920},height:{ideal:1080,max:1080},frameRate:{ideal:30},facingMode:'environment'};
}
async function applyDefaultCameraZoom(track){
    cameraHardwareZoomActive=false;
    if(!track||typeof track.getCapabilities!=='function'||typeof track.applyConstraints!=='function')return false;
    try{
      const caps=track.getCapabilities();
      const zoomCap=caps?.zoom;
      if(!zoomCap||!Number.isFinite(zoomCap.min)||!Number.isFinite(zoomCap.max)||zoomCap.max<=zoomCap.min)return false;
      const target=Math.min(zoomCap.max,Math.max(zoomCap.min,DEFAULT_CAMERA_ZOOM));
      await track.applyConstraints({advanced:[{zoom:target}]});
      const actual=track.getSettings?.()?.zoom;
      cameraHardwareZoomActive=Number.isFinite(actual)?actual>=1.5:target>=1.5;
      return cameraHardwareZoomActive;
    }catch(_){
      cameraHardwareZoomActive=false;
      return false;
    }
}
function applyLocked2xRoi(){
    if(manualRoi||!rtcOwnsAudio())return;
    stopAutoRoi();
    autoRoiLocked=true;
    if(cameraHardwareZoomActive){
      latestRoi=null;
      rtc.setVideoRoi(null);
      drawRoi();
      $('roiHint').textContent='已直接锁定硬件 2 倍变焦视野（不再自动调整）。';
      return;
    }
    latestRoi={type:'roi',box:[...DEFAULT_DIGITAL_ZOOM_ROI],auto:false,locked2x:true};
    rtc.setVideoRoi(latestRoi.box);
    drawRoi();
    $('roiHint').textContent='已直接锁定 2 倍居中视野（不再自动调整框位）。';
}
async function prepareBrewSource(own){
    let nextStream=null,openedURL=null;
    if(sourceKind==='camera'){
      const videoConstraints=await preferredCameraConstraints();
      nextStream=await navigator.mediaDevices.getUserMedia({audio:false,video:videoConstraints});
      if(own!==generation){nextStream.getTracks().forEach(t=>t.stop());return;}
      await applyDefaultCameraZoom(nextStream.getVideoTracks?.()[0]);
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
    transport.onconnectionstate=event=>{if(!active||own!==generation||ws!==transport)return;if(event.state==='connected'&&event.resumed){connectionInterrupted=false;framePending=null;rtcResumeClock=sourceTime();if(choosingBean){rtcResumeClock=null;void rtc.resume();}else send({type:'clock',t:rtcResumeClock});}if(event.state==='reconnecting'){connectionInterrupted=true;guide?.update(currentState,{active,interrupted:true});if(rtcOwnsAudio())rtc.pause();framePending=null;notice('连接中断，正在恢复；本机录制和已有进度保留。');}renderProgress(sourceTime());};
    transport.onclose=event=>{if(active&&own===generation&&ws===transport){recording?.log('transport.closed',{code:event.code,reason:event.reason,clean:event.wasClean,buffered_bytes:ws?.bufferedAmount||0});notice(event.code===4401?'登录已过期，本机录制已保留，请重新登录。':'连接已断开，已停止观察和播放，本机录制仍保留。');void stop('connection_lost');}};
}
async function beginRecording(ready,own,clickedAt){
    if(recording)return;
    if(!$('saveData').checked){$('recordingStatus').textContent='本次未开启音视频保存';return;}
    library??=await RecordingLibrary.open(identity.username);
    if(own!==generation)return;
    const stageRoot=stageLive?document.getElementById('stageLive'):null;
    const saved=await library.begin({video,stageRoot,sourceKind,serverSession:ready.session,
        audioStream:audioDestination.stream,includeMicrophone:$('recordMic').checked,
        onError:error=>{notice(error.message);void stop('recording_error');},
        onStatus:meta=>{
          $('recordingStatus').textContent=`正在本机保存 · ${meta.name} · ${(meta.total_bytes/1048576).toFixed(1)} MB`;
          for(const element of document.querySelectorAll('[data-recording-info]'))if(element.dataset.recordingInfo===meta.record_id)
            element.textContent=`${(meta.total_bytes/1048576).toFixed(1)} MB · ${Math.round(meta.duration_seconds)} 秒 · 录制中`;
        }});
    if(own!==generation){await saved.stop('start_cancelled');return;}
    recording=saved;
    recording.log('startup.timing',{click_to_recording_seconds:(recording.started-clickedAt)/1000});
    $('recordingStatus').textContent=stageRoot
      ?(recording.meta.microphone_opt_in?'正在本机保存舞台展示区域、你的语音和小熊播报':'正在本机保存舞台展示区域和小熊播报')
      :(recording.meta.microphone_opt_in?'正在本机保存原画面和助手声音，麦克风开启时同步录入':'正在本机保存原画面和 AI 播放声音');
}
async function beginBrewMedia(ready,own,clickedAt,preserveRTC=false){
    if(sourceKind!=='camera' && video.currentTime>.001) {
      await new Promise((resolve,reject)=>{video.addEventListener('seeked',resolve,{once:true});video.currentTime=0;});
    }
    const alreadyRecording=Boolean(recording);
    await beginRecording(ready,own,clickedAt);
    if(own!==generation)return;
    choosingBean=false;clearInterval(clockTimer);
    active=true;pending=0;lastCapture=-1;startAt=alreadyRecording?performance.now():(recording?.started||performance.now());
    recording?.log('brew.clock.started',{source_time:0});
    if(typeof visualAlertTerminals!=='undefined')visualAlertTerminals.clear();currentState={};connectionInterrupted=false;guide?.update(currentState,{active});lastStateReceived=performance.now();displayed.clear();stopAutoRoi();latestRoi=null;lastClockSent=-1;
    applyLocked2xRoi();
    framePending=null;latestPreview=null;latestOverview=null;lastOverviewSent=-100;overviewRequested=false;sessionId=ready.session;
    if(preserveRTC){
      if(!alreadyRecording){
        for(const track of rtc.current?.stream?.getAudioTracks?.()||[])lateRecordingReleases.push(recordRTCTrack(track,true));
        if(rtcOutputOwner?.track)lateRecordingReleases.push(recordRTCTrack(rtcOutputOwner.track));
      }
    }else if(rtcOwnsAudio()){
      const cameraTrack=ready.rtc?.sessionConfig?.videoEnabled?stream?.getVideoTracks?.()[0]:null;
      void rtc.start(sessionId,ready.rtc?.sessionConfig,rtcPrepared,ready.rtc?.opening,cameraTrack);
      rtcPrepared=null;
    }
    $('manual').open=true;
    $('cache').textContent=stageLive ? '摄像头识别或口头确认当前动作后，小熊会提示下一步' : ready.rtc?.sessionConfig?.videoEnabled
      ? '麦麦相机问答 · 步骤由口头或按钮确认'
      : '步骤由口头或按钮确认';
    $('empty').style.display='none';$('liveBadge').textContent='● 正在观察';$('stop').disabled=false;
    $('source').disabled=true;$('pours').disabled=true;$('saveData').disabled=true;$('uploadData').disabled=true;
    $('events').replaceChildren();notice('');
    await video.play();
    if(!active||own!==generation)return;
    send({type:'clock',t:sourceTime()});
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
  const previousId=authoritativeBean?.id;
  beanSelectionRevision=revision;authoritativeBean=bean;
  selectedBeanId=bean.id;$('beanSelection').textContent='已选 '+bean.name;
  renderBeanSelection();
  if(previousId&&previousId!==bean.id)stageLive?.showBeanSpotlight?.(resolveBean(bean));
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
  stageLive?.showBeanSpotlight?.(resolveBean(bean));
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
  if(active||starting||stopping||uploading||deleting)return;await booted;
  if(active||starting||stopping||uploading||deleting)return;
  if(!identity){location.replace(stageLive?'/login?view=stage':'/login');return;}
  if(!rtcOwnsAudio()){notice('实时语音未配置，无法开始体验。');return;}
  voiceTransport='rtc';
  const preselectedStageBean=stageLive ? selectedBeanId : null;
  const experience=Boolean(stageLive)||(rtcOwnsAudio()&&rtcSettings?.voiceBeanSelection===true&&!selectedBeanId);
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
        transport.onopen=()=>{if(!current()){done(reject,Error('cancelled'));return;}transport.send(JSON.stringify({type:'start',csrf:identity.csrf,bean_id:experience?null:selectedBeanId,save_recording:$('saveData').checked,source:sourceKind,...(stageLive?{stage_live:true}:{pours:Number($('pours').value)}),...(experience?{experience:true}:{}),...(rtcOwnsAudio()?{voice_transport:'rtc'}:{})}));};
        transport.onerror=()=>done(reject,Error('连接失败，登录可能已过期。请刷新页面。'));
        transport.onclose=()=>done(reject,Error('连接已关闭，请重新登录后再试。'));
        let bound=false;
        transport.onmessage=({data})=>{if(!current())return;const m=JSON.parse(data);if(m.type==='ready'){if(bound){handle(m);return;}bound=true;epoch=m.epoch;done(resolve,m);}else if(m.type==='error'&&!bound)done(reject,Error(m.text));else handle(m);};
      });
    })();
    const ready=(await Promise.all([mediaTask,transportTask]))[1];
    if(own!==generation||!ready){abandon();return;}
    if(ready.voice_transport!=='rtc')throw Error('实时语音未开启。');
    voiceTransport='rtc';
    bindExperienceTransport(transport,own);
    if(experience){
      const omni=rtcSettings?.provider==='omni';
      active=true;choosingBean=true;globalThis._pageChoseBean=false;experienceStartedAt=clickedAt;experienceReady=ready;
      sessionId=ready.session;epoch=ready.epoch;currentState={};connectionInterrupted=false;
      guide?.setStageState?.({phase:'choose_bean',choosing_bean:true},{active:true});
      $('beanSelection').textContent=omni?'等待语音选豆':'小熊正在听你选豆';$('liveBadge').textContent='● 语音选豆';
      $('phase').textContent='语音选豆';$('message').textContent=omni?'听完小熊问候后说出豆名，也可以点选豆卡。':'告诉小熊今天想喝哪支咖啡豆，也可以点选豆卡。';
      $('source').disabled=true;$('pours').disabled=true;$('uploadData').disabled=true;
      renderBeanSelection();
      clockTimer=setInterval(()=>{if(active&&choosingBean)send({type:'ping'});},4000);
      const cameraTrack=ready.rtc?.sessionConfig?.videoEnabled?stream?.getVideoTracks?.()[0]:null;
      if(cameraTrack){
        $('empty').style.display='none';
        await video.play();
        if(own!==generation){abandon();return;}
        applyLocked2xRoi();
        if(stageLive?.autoArchive)await beginRecording(ready,own,clickedAt);
        if(own!==generation){abandon();return;}
      }
      if(preselectedStageBean){
        globalThis._pageChoseBean=true;
        send({type:'choose_bean',bean_id:preselectedStageBean});
      }
      void rtc.start(sessionId,ready.rtc?.sessionConfig,rtcPrepared,ready.rtc?.opening,cameraTrack);
      rtcPrepared=null;starting=false;renderBeanSelection();
      if(ready.bean)acceptExperienceBean(ready.bean);
      notice(omni
        ? '小熊会先问你想喝什么咖啡。听完后直接说“我选水洗埃塞俄比亚”就好，无需唤醒词。选豆后用口头或按钮确认每一步。'
        : '可以直接说豆名，例如“我想喝水洗埃塞俄比亚这支”。');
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
  cancelFallback();spokenFallbacks.clear();
  currentState={};displayed.clear();
  beanSelectedAt=m.bean?performance.now():null;brewTimingSent=false;$('brewElapsed').hidden=true;
  if(m.choosing_bean||!m.bean){
    choosingBean=true;authoritativeBean=null;selectedBeanId='';
    stopAutoRoi();latestRoi=null;drawRoi();
    stageLive?.hideBeanSpotlight?.();
    $('beanSelection').textContent='等待语音选豆';$('liveBadge').textContent='● 语音选豆';
    $('phase').textContent='语音选豆';$('message').textContent='请说出想喝的豆名，也可以点选豆卡。';
    guide?.setStageState?.({phase:'choose_bean',choosing_bean:true},{active:true});
    renderBeanSelection();renderProgress(sourceTime());
    return;
  }
  choosingBean=false;authoritativeBean=m.bean;selectedBeanId=m.bean.id;
  $('beanSelection').textContent='已选 '+m.bean.name;
  stageLive?.showBeanSpotlight?.(resolveBean(m.bean));
  guide?.update?.({phase:'acquire',choosing_bean:false,bean_id:m.bean.id},{active:true,interrupted:connectionInterrupted});
  renderBeanSelection();
  if(typeof reportBeanCard==='function')reportBeanCard(m.bean, m.revision);
  renderProgress(sourceTime());
  stopAutoRoi();latestRoi=null;
  applyLocked2xRoi();
}
function handle(m){
  if(m.type==='rtc_user_caption'&&active&&m.session===sessionId&&m.epoch===epoch&&rtcOwnsAudio()){rtc.callbackCaption(m);return;}
  if(m.type==='cup_restarted'){applyCupRestart(m);return;}
  if(m.type==='stage_demo'){guide?.demonstrateStage?.(m.stage_id, m);return;}
  if(m.type==='workflow_voice_fallback'&&active&&typeof m.id==='string'&&typeof m.text==='string'){
    speakFallback(m);
    recording?.log('voice.backend_unavailable',{reason:'workflow_audio_missing',id:m.id,text:m.text});
    $('voiceAnswer').textContent=m.text;
    guide?.syncSpeechStage?.(m.text);
    return;
  }
  if(m.type==='notice'&&m.code==='omni_guidance_unverified'&&active){
    recording?.log('server.notice',{message:m.text,code:m.code});
    return;
  }
  if(m.type==='bean_selected'){acceptExperienceBean(m.bean,m);return;}
  if(m.type==='ready'&&m.resumed){epoch=m.epoch;sessionId=m.session;connectionInterrupted=false;currentState.connection_gap=true;guide?.update(currentState,{active});framePending=null;latestPreview=null;latestOverview=null;lastOverviewSent=-100;overviewRequested=false;if(choosingBean){currentState.connection_gap=false;void rtc.resume();}else{send({type:'clock',t:sourceTime()});$('manual').open=true;}return;}
  if(m.type==='frame.ack'&&m.session===sessionId&&framePending?.id===m.frame_id){framePending=null;flushFrames();return;}
  if(m.type==='roi'){latestRoi=m;worker?.postMessage(m);drawRoi();flushFrames();}
  if(m.type==='state'){state(m.state);if(m.stats)$('network').textContent=`上传低清帧 ${m.stats.previews} · 按需补取 ${m.stats.details} · ${(m.stats.bytes/1048576).toFixed(2)} MB`;}
  if(m.type==='event'&&(!liveGuide||m.event.kind!=='speech'))appendEvent(m.event);
  if(m.type==='rtc_guidance'&&rtcOwnsAudio())rtc.offerGuidance(m.guidance);
  if(m.type==='detail.request')worker?.postMessage({type:'fetch',request:m});
  if(m.type==='notice'||m.type==='error'){if(m.code==='resume_confirm')$('manual').open=true;recording?.log('server.notice',{message:m.text,code:m.code});notice(m.text);}
}
async function stop(reason='user_stop'){
  if(stopping)return stopping;
  stopping=(async()=>{
    cancelFallback();spokenFallbacks.clear();
    ++generation;active=false;starting=false;choosingBean=false;beanActivation=null;experienceReady=null;experienceStartedAt=null;cameraHardwareZoomActive=false;
    stopAutoRoi();
    selectRoi(false);
    lateRecordingReleases.splice(0).forEach(release=>release?.());
    guide?.setLipFrame52?.(null);guide?.stop();guide?.update({}, {active:false});framePending=null;latestPreview=null;latestOverview=null;connectionInterrupted=false;$('start').disabled=true;
    rtc.stop();rtcPrepared=null;
    if(callback!==undefined)video.cancelVideoFrameCallback?.(callback);
    clearInterval(clockTimer);
    send({type:'stop',...(completedBrewTiming?{brew_timing:completedBrewTiming}:{})});ws?.close();ws=null;
    worker?.postMessage({type:'close'});worker?.terminate();worker=null;
    const saved=recording;recording=null;
    const saving=saved?.stop(reason);
    video.pause();stream?.getTracks().forEach(t=>t.stop());stream=null;video.srcObject=null;
    if(objectURL){URL.revokeObjectURL(objectURL);objectURL=null;}
    if(saving) {
      $('recordingStatus').textContent='正在完成本机保存…';
      let result;
      try {result=await saving;$('recordingStatus').textContent=`已保存到本机浏览器 · ${result.name}`;}
      catch(error){$('recordingStatus').textContent='录像未能完整写入，已有片段可在练习记录中恢复。';}
      if(stageLive?.autoArchive && result?.total_bytes>0 && reason!=='page_closed'){
        const archiveUpload=(async()=>{
          try {
            if(reason!=='new_cup')$('recordingStatus').textContent='正在归档测试录像…';
            const archived=await library.upload(result.record_id,api,(done,total)=>{
              if(!active&&!starting)$('recordingStatus').textContent=`正在归档测试录像 · ${Math.round(done/total*100)}%`;
            });
            if(!active&&!starting)$('recordingStatus').textContent=`测试录像已归档 · ${archived.name}`;
          }catch(error){
            if(!active&&!starting)$('recordingStatus').textContent='归档未完成，浏览器备份已保留。可在练习记录中续传。';
          }
        })();
        if(reason!=='new_cup')await archiveUpload;
      }
    }
    if(reason!=='new_cup' && audioContext?.state==='running')await audioContext.suspend();
    $('liveBadge').textContent='已停止';$('stop').disabled=true;
    $('source').disabled=false;$('pours').disabled=false;$('saveData').disabled=false;
    $('recordMic').disabled=!$('saveData').checked;
    $('cache').textContent='推理缓存已释放，已保存的录制继续保留';
    if(reason==='new_cup')void refreshRecordings(); else await refreshRecordings();
  })();
  try {await stopping;}finally{stopping=null;selectedBeanId=null;beanSelectedAt=null;beanSelectionRevision=0;beanChangeAllowed=false;authoritativeBean=null;brewTimingSent=false;completedBrewTiming=null;$('beanSelection').textContent='请选择下一杯的咖啡豆';if(stageLive&&!document.hidden&&!['page_closed','logout'].includes(reason))guide?.setStageState?.({phase:'choose_bean',choosing_bean:true},{active:true});renderBeanSelection();}
}
async function startNewCup(){
  if(restartingCup||(!active&&!starting&&!stopping))return;
  restartingCup=true;
  renderBeanSelection();
  try{
    $('voiceQuestion').textContent='';
    $('voiceAnswer').textContent='';
    await stop('new_cup');
    await start();
  }finally{
    restartingCup=false;
    renderBeanSelection();
  }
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
stageLive?.onNewCup?.(()=>void startNewCup());
if(location.hash==='#recordingLibrary')$('recordingLibrary').open=true;
$('voiceMute').onclick=()=>{const muting=!rtc.muted&&!!rtc.current?.client&&['connected','speaking','muted'].includes(rtc.status);void rtc.toggleMute();if(muting)guide?.setLipFrame52?.(null);};
$('saveData').onchange=()=>{$('recordMic').disabled=!$('saveData').checked;};
$('source').onchange=()=>{$('file').hidden=$('source').value!=='file';};
$('logout').onclick=async()=>{await stop('logout');try{await api('/api/auth/logout',{method:'POST',json:{}});}finally{location.replace('/login');}};
document.querySelectorAll('[data-action]').forEach(element=>element.onclick=()=>{if(active&&!choosingBean){recording?.log('manual',{action:element.dataset.action});send({type:'manual',action:element.dataset.action});}else notice('请先开启助手。');});
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){guide?.pauseMotion?.();recording?.flush();return;}
  if(rtcOwnsAudio()&&active&&!connectionInterrupted){
    void rtc.resumeMedia();
    if(rtc.status==='paused'){
      rtcResumeClock=sourceTime();
      if(choosingBean){rtcResumeClock=null;void rtc.resume();}
      else send({type:'clock',t:rtcResumeClock});
    }
  }
});
window.addEventListener('beforeunload',event=>{if(recording||(stageLive?.autoArchive&&stopping)){event.preventDefault();event.returnValue='';}});
window.addEventListener('pagehide',()=>{recording?.flush();void stop('page_closed');});
let selectingRoi=false,dragStart=null,dragBox=null;
let autoRoiTimer=null,autoRoiBusy=false,autoRoiTarget=null,autoRoiUpdatedAt=0,autoRoiStableCount=0,autoRoiLocked=false;
const picker=$('roiPicker');
function roiMoved(a,b,threshold=0.015){
  if(Boolean(a)!==Boolean(b))return true;
  if(!a||!b)return false;
  return a.some((v,i)=>Math.abs(v-b[i])>threshold);
}
function stopAutoRoi(){
  if(autoRoiTimer){clearTimeout(autoRoiTimer);autoRoiTimer=null;}
  autoRoiBusy=false;autoRoiTarget=null;autoRoiUpdatedAt=0;autoRoiStableCount=0;autoRoiLocked=false;
}
async function detectAutoRoi(){
  if(!active||choosingBean||manualRoi||autoRoiLocked||autoRoiBusy||!video.videoWidth||!video.videoHeight)return false;
  autoRoiBusy=true;
  try{
    const scale=Math.min(1,640/Math.max(video.videoWidth,video.videoHeight));
    const canvas=document.createElement('canvas');
    canvas.width=Math.max(1,Math.round(video.videoWidth*scale));
    canvas.height=Math.max(1,Math.round(video.videoHeight*scale));
    canvas.getContext('2d').drawImage(video,0,0,canvas.width,canvas.height);
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',0.82));
    if(!blob||!active||choosingBean||manualRoi||autoRoiLocked)return false;
    const headers={'Content-Type':'image/jpeg'};
    if(autoRoiTarget&&performance.now()-autoRoiUpdatedAt<=8000)headers['X-ROI-Previous']=JSON.stringify(autoRoiTarget);
    const data=await api('/api/roi/detect',{method:'POST',headers,body:blob,timeout:8000});
    if(!active||choosingBean||manualRoi||autoRoiLocked)return false;
    const rawBox=normalizedVisualFocus(data?.box);
    const target=Array.isArray(data?.target)&&data.target.length===4?data.target:null;
    let box=rawBox;
    if(box&&!cameraHardwareZoomActive&&target&&(box[2]>0.62||box[3]>0.65)){
      const w=Math.min(box[2],0.54),h=Math.min(box[3],0.58);
      const cx=target[0]+target[2]/2,cy=target[1]+target[3]/2;
      const x=Math.max(0,Math.min(1-w,cx-w/2)),y=Math.max(0,Math.min(1-h,cy-h/2));
      box=normalizedVisualFocus([x,y,w,h])||box;
    }
    if(box){
      autoRoiUpdatedAt=performance.now();
      autoRoiTarget=target;
      const hadAuto=Boolean(latestRoi?.box)&&!latestRoi?.fallback;
      const stable=hadAuto&&!roiMoved(latestRoi.box,box,0.04);
      autoRoiStableCount=stable?autoRoiStableCount+1:1;
      const changed=roiMoved(latestRoi?.box||null,box)||Boolean(latestRoi?.fallback);
      if(!stable||!hadAuto){
        latestRoi={type:'roi',box,auto:true,fallback:false};
        if(changed){
          if(rtcOwnsAudio())rtc.setVideoRoi(box);
          drawRoi();
          recording?.log('vision.roi',{box,scope:'model_input_only',auto:true,ms:data?.ms});
        }
      }
      if(autoRoiStableCount>=2){
        autoRoiLocked=true;
        if(autoRoiTimer){clearTimeout(autoRoiTimer);autoRoiTimer=null;}
        drawRoi();
        $('roiHint').textContent='已自动锁定器具工位（防漂移）；如需重新定位请点「自动框选」或手动框选。';
      }else{
        $('roiHint').textContent='正在稳定锁定器具工位（本地 YOLO）…';
      }
      return true;
    }
    if(latestRoi?.auto&&!latestRoi?.fallback&&performance.now()-autoRoiUpdatedAt>8000){
      latestRoi=null;autoRoiTarget=null;autoRoiUpdatedAt=0;autoRoiStableCount=0;
      if(!cameraHardwareZoomActive){
        applyFallbackDigitalZoomRoi();
      }else{
        if(rtcOwnsAudio())rtc.setVideoRoi(null);
        drawRoi();
        $('roiHint').textContent='未检测到桌面器具，暂发全画面，摆好器具后将自动锁定。';
      }
      recording?.log('vision.roi',{box:latestRoi?.box||null,scope:'model_input_only',auto:true,expired:true});
    }
    return false;
  }catch(_){
    return false;
  }finally{
    autoRoiBusy=false;
  }
}
function scheduleAutoRoi(){
  if(!active||manualRoi||!rtcOwnsAudio())return;
  applyLocked2xRoi();
}
function videoRect(){
  const width=video.clientWidth,height=video.clientHeight,ratio=Math.min(width/(video.videoWidth||1),height/(video.videoHeight||1));
  const w=video.videoWidth*ratio,h=video.videoHeight*ratio;return {x:(width-w)/2,y:(height-h)/2,w,h};
}
function drawRoi(){
  picker.width=video.clientWidth;picker.height=video.clientHeight;
  const ctx=picker.getContext('2d'),r=videoRect(),box=dragBox||manualRoi||latestRoi?.box;
  ctx.clearRect(0,0,picker.width,picker.height);if(!box||!r.w)return;
  const [x,y,w,h]=box;
  const px=r.x+x*r.w,py=r.y+y*r.h,pw=w*r.w,ph=h*r.h;
  const isManual=Boolean(dragBox||manualRoi);
  const dash=selectingRoi?[]:[8,5];
  ctx.save();
  ctx.setLineDash(dash);
  ctx.strokeStyle='rgba(0,0,0,0.45)';ctx.lineWidth=4.5;
  ctx.strokeRect(px,py,pw,ph);
  ctx.strokeStyle=isManual?'#ffd98e':'#4ade80';ctx.lineWidth=2.5;
  ctx.strokeRect(px,py,pw,ph);
  if(pw>=72){
    const label=isManual?'手动框选':latestRoi?.locked2x?'2x 已锁定':autoRoiLocked?'已锁定':'定位中';
    ctx.setLineDash([]);
    ctx.font='600 11px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif';
    const tw=ctx.measureText(label).width+10;
    ctx.fillStyle='rgba(12,24,18,0.78)';
    ctx.fillRect(px,Math.max(0,py),tw,17);
    ctx.fillStyle=isManual?'#ffd98e':'#4ade80';
    ctx.textBaseline='top';
    ctx.fillText(label,px+5,Math.max(0,py)+3);
  }
  ctx.restore();
}
function roiPoint(e){
  const r=videoRect(),b=picker.getBoundingClientRect();
  if(!r.w||!r.h)return null;
  return [Math.max(0,Math.min(1,(e.clientX-b.left-r.x)/r.w)),Math.max(0,Math.min(1,(e.clientY-b.top-r.y)/r.h))];
}
function selectRoi(enabled){
  selectingRoi=enabled;dragStart=null;dragBox=null;
  picker.style.pointerEvents=enabled?'auto':'none';
  $('chooseRoi').setAttribute('aria-pressed',String(enabled));
  $('roiHint').textContent=enabled?'拖框包含滤杯、分享壶和壶嘴活动范围。':manualRoi
    ?'已锁定：完整录像保留全景，仅把框内画面发给视觉模型。'
    :'完整录像保留全景；锁定后仅把框内画面发给视觉模型。';
  drawRoi();
}
function applyRoi(box){
  manualRoi=normalizedVisualFocus(box);
  if(manualRoi)stopAutoRoi();
  else {latestRoi=null;autoRoiTarget=null;autoRoiUpdatedAt=0;autoRoiStableCount=0;autoRoiLocked=false;}
  if(stageLive)saveStageVisualFocus(manualRoi);
  if(rtcOwnsAudio())rtc.setVideoRoi(manualRoi);
  else send({type:'roi.manual',box:manualRoi});
  recording?.log('vision.roi',{box:manualRoi,scope:'model_input_only'});
  selectRoi(false);
  if(!manualRoi&&active)applyLocked2xRoi();
}
$('chooseRoi').onclick=()=>{if(active&&video.videoWidth)selectRoi(!selectingRoi);};
$('autoRoi').onclick=()=>{if(active)applyRoi(null);};
picker.onpointerdown=e=>{if(!selectingRoi)return;dragStart=roiPoint(e);if(dragStart)picker.setPointerCapture(e.pointerId);};
picker.onpointermove=e=>{if(!dragStart)return;const p=roiPoint(e);if(!p)return;dragBox=[Math.min(p[0],dragStart[0]),Math.min(p[1],dragStart[1]),Math.abs(p[0]-dragStart[0]),Math.abs(p[1]-dragStart[1])];drawRoi();};
picker.onpointerup=()=>{if(dragBox&&dragBox[2]>.05&&dragBox[3]>.05)applyRoi(dragBox);else selectRoi(false);};
picker.onpointercancel=()=>selectRoi(false);
window.addEventListener('resize',drawRoi);
if(typeof ResizeObserver==='function')new ResizeObserver(()=>drawRoi()).observe(video);
video.addEventListener('resize',drawRoi);
selectRoi(false);
