from __future__ import annotations
import asyncio,base64,binascii,contextlib,hmac,json,math,os,secrets,struct,time,uuid
from collections import deque
from pathlib import Path
from dataclasses import asdict, replace
from fastapi import FastAPI,WebSocket,WebSocketDisconnect,HTTPException,Request
from fastapi.responses import FileResponse,JSONResponse,RedirectResponse
from fastapi.staticfiles import StaticFiles
from .beans import BEANS, BY_ID, selected_bean
from .domain import Coach,Recipe,SAY,Event,Observation,Phase
from .scene_health import SceneHealth
from . import __version__,rtc_voice,rtc_relay,rtc_omni,rtc_model,bean_dialogue
from .rtc_sop import bean_opening
from .roi import Region,valid_box
from .vision import Vision,Frame,validate_jpeg
from .speech import Speech,ROOT
from .auth import AuthStore,COOKIE,LoginLimited,bounded_json,same_origin,secure_request
from .recordings import RecordingStore
from .voice import Voice,enabled as voice_enabled
from .dialogue import live_guide_enabled, respond as guide_respond, dialogue_signature, remember

STATIC=Path(__file__).parent/'static'
@contextlib.asynccontextmanager
async def lifespan(app):
    warmup_task=None
    if os.getenv('COFFEE_RTC_PROVIDER','').strip()=='omni' and os.getenv('COFFEE_OMNI_SKIP_WARMUP')!='1' and 'PYTEST_CURRENT_TEST' not in os.environ:
        warmup_task=asyncio.create_task(rtc_omni.warm_prefix())
    yield
    if warmup_task and not warmup_task.done():
        warmup_task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await warmup_task
    for bridge in list(http_lives.values()):await bridge.close('server_shutdown')
    for live in list(socket_lives.values()):await live.close();sessions.discard(live.id)
    socket_lives.clear()
app=FastAPI(title='Coffee Helper',version=__version__,docs_url=None,redoc_url=None,openapi_url=None,lifespan=lifespan)
app.mount('/static',StaticFiles(directory=STATIC),name='static')
model_slot=asyncio.Semaphore(1)
sessions=set()
http_lives={}
socket_lives={}
RESUME_SECONDS=60.
auth=AuthStore(ROOT)
recordings=RecordingStore(ROOT)
voice=Voice()

@app.middleware('http')
async def protect(request:Request,call_next):
    model_route = rtc_model.PATH.fullmatch(request.url.path)
    if model_route and request.method == 'POST':
        return await call_next(request)
    public={'/login','/static/login.js','/static/style.css','/api/auth/login','/healthz','/favicon.ico'}
    if request.url.path in ('/login','/api/auth/login') and not secure_request(request):
        return JSONResponse({'detail':'请使用 HTTPS 入口登录'},status_code=400)
    user=auth.identify(request.cookies.get(COOKIE));request.state.user=user
    if request.url.path not in public and not user:
        if request.url.path=='/stage':
            view='stage-demo' if request.query_params.get('demo')=='1' else 'stage'
            return RedirectResponse('/login?view='+view,status_code=303)
        return RedirectResponse('/login',status_code=303) if request.url.path=='/' else JSONResponse({'detail':'请先登录'},status_code=401)
    if request.method not in ('GET','HEAD','OPTIONS') and request.url.path!='/api/auth/login':
        if not user or not same_origin(request.headers.get('origin'),request.url) or not hmac.compare_digest(request.headers.get('x-csrf-token',''),user['csrf']):
            return JSONResponse({'detail':'请求验证失败，请刷新页面后重试'},status_code=403)
    response=await call_next(request)
    response.headers['X-Content-Type-Options']='nosniff'
    response.headers['Referrer-Policy']='same-origin'
    response.headers['Permissions-Policy']='camera=(self), microphone='+('(self)' if voice_enabled() or rtc_voice.public_config() else '()')
    socket_origin=('wss://' if request.url.scheme=='https' else 'ws://')+request.url.netloc
    rtc=rtc_voice.public_config()
    rtc_origins=(' '+rtc['endpoint']+' '+rtc['endpoint'].replace('https://','wss://',1)) if rtc else ''
    wmp2 = rtc and rtc['transport']=='websocket'
    # The pinned WMP2 SDK creates a Blob URL for its microphone AudioWorklet.
    # WASM may run only in the same-origin codec worker.
    rtc_script_sources = ' blob:' if wmp2 and request.url.path in ('/','/stage') else ''
    if wmp2 and request.url.path=='/static/audio-codecs/codec-worker.js':
        rtc_script_sources += " 'wasm-unsafe-eval'"
    response.headers['Content-Security-Policy']=f"default-src 'self'; script-src 'self'{rtc_script_sources}; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; worker-src 'self' blob:; connect-src 'self' {socket_origin}{rtc_origins}; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    response.headers['Cache-Control']='no-store'
    return response

@app.get('/healthz')
def healthz():return {'ok':True,'version':__version__}

@app.post('/internal/rtc-model/{identifier}/v1/chat/completions')
async def rtc_model_callback(identifier: str, request: Request):
    if not rtc_model.PATH.fullmatch(request.url.path):
        raise HTTPException(404, '模型会话不存在')
    bridge = http_lives.get(identifier)
    live = bridge.live if bridge else socket_lives.get(identifier)
    return await rtc_model.respond(request, live)

@app.get('/login')
def login_page():return FileResponse(STATIC/'login.html')

@app.post('/api/auth/login')
async def login(request:Request):
    if not same_origin(request.headers.get('origin'),request.url):raise HTTPException(403,'请求来源无效')
    if not secure_request(request):raise HTTPException(400,'请使用 HTTPS 入口登录')
    data=await bounded_json(request,4096)
    username=str(data.get('username','')).strip();password=str(data.get('password',''))
    if not 1<=len(username)<=40 or not 1<=len(password)<=256:raise HTTPException(401,'账号或密码不正确')
    try:result=await asyncio.to_thread(auth.login,username,password,request.client.host if request.client else 'unknown')
    except LoginLimited:raise HTTPException(429,'尝试次数过多，请五分钟后重试',headers={'Retry-After':'300'})
    if not result:raise HTTPException(401,'账号或密码不正确')
    response=JSONResponse({'username':result['username'],'csrf':result['csrf']})
    response.set_cookie(COOKIE,result['token'],max_age=43200,httponly=True,samesite='strict',secure=request.url.scheme=='https',path='/')
    return response

@app.get('/api/auth/me')
def me(request:Request):return request.state.user

@app.post('/api/auth/logout')
def logout(request:Request):
    auth.logout(request.cookies.get(COOKIE));response=JSONResponse({'ok':True})
    response.delete_cookie(COOKIE,path='/');return response

@app.get('/api/recordings')
def list_recordings(request:Request):return {'recordings':recordings.list(request.state.user['username'])}

@app.post('/api/recordings')
async def create_recording(request:Request):
    payload=await bounded_json(request)
    return recordings.create(request.state.user['username'],payload)

@app.get('/api/recordings/{identifier}')
def recording_status(identifier:str,request:Request):
    entry,directory=recordings.get(request.state.user['username'],identifier)
    return recordings.public(entry,directory)

@app.put('/api/recordings/{identifier}/chunks')
async def upload_chunk(identifier:str,request:Request):return await recordings.append(request.state.user['username'],identifier,request)

@app.post('/api/recordings/{identifier}/complete')
async def complete_recording(identifier:str,request:Request):return await recordings.complete(request.state.user['username'],identifier)

@app.get('/api/recordings/{identifier}/download')
def download_recording(identifier:str,request:Request):
    entry,directory=recordings.get(request.state.user['username'],identifier)
    if entry['status']!='complete':raise HTTPException(409,'上传尚未完成')
    return FileResponse(directory/'video.webm',media_type='video/webm',filename=entry['name']+'.webm')

@app.get('/')
def index():return FileResponse(STATIC/'index.html')

@app.get('/stage')
def stage(request:Request):
    return FileResponse(STATIC/('stage.html' if request.query_params.get('demo')=='1' else 'index.html'))

@app.get('/api/health')
async def health():
    return {'ok':True,'version':__version__,'sessions':len(sessions),'camera_only':True,
        'preview_fps':2,'preview_side':480,'archive_fps':15,'archive_seconds':600}

@app.get('/api/speech/catalog')
async def speech_catalog():
    if live_guide_enabled():return {'version':__version__,'clips':{}}
    speech=Speech()
    try:return {'version':__version__,'clips':speech.catalog()}
    finally:await speech.close()

@app.get('/api/voice/config')
def voice_config():
    config={'enabled':voice_enabled(),'max_seconds':12,'input_format':'wav'}
    if live_guide_enabled():config['live_guide']=True
    rtc=rtc_voice.public_config()
    if rtc:config['rtc']=rtc
    return config

def owned_voice(request,identifier):
    # Unlike owned_http, voice must never extend the visual transport's lease.
    bridge=http_lives.get(identifier)
    if bridge is not None:
        if bridge.closed or time.monotonic()-bridge.last_seen>45:raise HTTPException(404,'会话已结束')
        live=bridge.live
    else:live=socket_lives.get(identifier)
    if live is None or live.username!=request.state.user['username'] or not live.active or live.ws is None:
        raise HTTPException(404,'会话已结束')
    return live

@app.post('/api/live/{identifier}/voice')
async def voice_question(identifier:str,request:Request):
    def resolve():
        user=auth.identify(request.cookies.get(COOKIE))
        if not user or user['username']!=request.state.user['username']:raise HTTPException(401,'请先登录')
        live=owned_voice(request,identifier)
        if getattr(live,'voice_transport','legacy')=='rtc':raise HTTPException(409,'此会话使用实时语音')
        return live
    return await voice.respond(request,resolve)

def owned_rtc(request,identifier):
    live=owned_voice(request,identifier)
    if getattr(live,'voice_transport','legacy')!='rtc':raise HTTPException(409,'此会话未启用实时语音')
    return live

@app.post('/api/live/{identifier}/rtc/token')
async def rtc_token(identifier:str,request:Request):
    live=owned_rtc(request,identifier)
    # The endpoint takes no settings/body, including empty JSON overrides.
    async for chunk in request.stream():
        if chunk:raise HTTPException(400,'此接口不接受客户端配置')
    def check():
        user=auth.identify(request.cookies.get(COOKIE))
        if not user or user['username']!=request.state.user['username']:raise HTTPException(401,'请先登录')
        if owned_rtc(request,identifier) is not live:raise HTTPException(404,'会话已结束')
    config=rtc_voice.configuration()
    if config and config.provider=='omni':
        check()
        if not live.omni_voice or live.rtc_relay.active is not None:
            raise HTTPException(409,'实时语音连接正在使用')
        return live.rtc_relay.issue({'value':secrets.token_urlsafe(32),
            'expires_at':int(time.time())+60},rtc_voice.OMNI_RELAY_ORIGIN,live.epoch,'omni')
    if config and config.same_origin_relay:return await rtc_relay.issue_handle(live,check)
    return await rtc_voice.issue_token(check)

@app.websocket('/api/live/{identifier}/rtc/ws')
async def rtc_socket(identifier:str,ws:WebSocket):
    await serve_rtc_socket(identifier,ws,omni=False)

@app.websocket('/api/live/{identifier}/rtc/omni')
async def omni_socket(identifier:str,ws:WebSocket):
    await serve_rtc_socket(identifier,ws,omni=True)

async def serve_rtc_socket(identifier,ws,*,omni):
    expected=None
    def check():
        user=auth.identify(ws.cookies.get(COOKIE))
        if not user:raise HTTPException(401,'请先登录')
        ws.state.user=user
        live=owned_rtc(ws,identifier)
        if live.omni_voice!=omni or expected is not None and live is not expected:
            raise HTTPException(404,'会话已结束')
        return live
    try:
        expected=check()
    except HTTPException:
        ws.scope['query_string']=b''
        await ws.close(code=1008)
        return
    await (rtc_omni.serve if omni else rtc_relay.serve)(ws,expected,check)

@app.get('/api/live/{identifier}/rtc/observation')
async def rtc_observation(identifier:str,request:Request):
    live=owned_rtc(request,identifier)
    if live.preview_only:raise HTTPException(403,'导览预览不读取实际画面')
    if live.choosing_bean:
        return {'phase':'choose_bean','fresh':False,'bean':None,'revision':0,
                'workflow':{'progress':None,'next_action':{'instruction':bean_dialogue.OPENING}}}
    if live.omni_stage:return rtc_omni.state(live)
    result = live.rtc_observation.read(live)
    marker = result['workflow']['progress']
    if marker and marker['fresh']:
        live.rtc_progress_receipt(marker['id'], 'observation_read')
    return result

@app.get('/audio/{name}')
def audio(name:str):
    if len(name)!=28 or not name.endswith(('.wav','.m4a')) or any(c not in '0123456789abcdef' for c in name[:-4]):raise HTTPException(404)
    path=ROOT/'var/audio'/name
    if not path.is_file():raise HTTPException(404)
    return FileResponse(path,media_type='audio/mp4' if name.endswith('.m4a') else 'audio/wav',headers={'Cache-Control':'private, max-age=86400'})

@app.get('/api/beans')
def bean_catalog():
    return {'beans': BEANS}


class Live:
    def __init__(self,ws,recipe,username,client_settings=None):
        self.http_transport=(client_settings or {}).get('transport')=='https_poll'
        self.voice_transport=(client_settings or {}).get('voice_transport','legacy')
        self.omni_voice=self.voice_transport=='rtc' and os.getenv('COFFEE_RTC_PROVIDER','').strip()=='omni'
        self.preview_only=(client_settings or {}).get('preview_only') is True
        self.omni_video=self.omni_voice and not self.preview_only and (client_settings or {}).get('source')=='camera'
        self.omni_stage=self.omni_video and (client_settings or {}).get('stage_live') is True
        self.omni_visual=None
        self.omni_preparation_override=None
        self.omni_workflow_paused=False
        self.selected_bean=(client_settings or {}).get('bean')
        self.bean_opening=(bean_opening(self.selected_bean)
                           if self.selected_bean and self.voice_transport=='rtc' else None)
        self.experience=(client_settings or {}).get('experience') is True
        self.choosing_bean=self.experience and self.selected_bean is None
        self.bean_selected_pending=False
        self.bean_selected_source=None
        self.bean_selection_lock=asyncio.Lock()
        self.bean_proposal=None
        self.bean_selection_turns={}
        self.bean_turn_version=0
        self.bean_turn_versions={}
        self.bean_turn_replies={}
        self.bean_dialogue_context=deque(maxlen=2)
        self.bean_refusal_joke_used=False
        self.bean_dialogue_ended=False
        self.brew_timing_recorded=False
        self.first_pour_source_t=None
        self.rtc_observation=rtc_voice.ObservationState();self.rtc_progress_versions={}
        self.rtc_relay=rtc_relay.RelayState()
        self.ws=ws;self.username=username;self.coach=Coach(recipe)
        self.vision=None if self.preview_only or self.omni_stage else Vision()
        self.speech=None if self.preview_only or self.omni_stage else Speech()
        self.resume_task=None;self.resume_needs_confirmation=False;self.detached_at=None
        self.frames=deque(maxlen=16);self.signal=asyncio.Event();self.active=True
        self.voice_active=False
        self.proactive_task=None;self.proactive_phases=set();self.dialogue_generation=0
        self.scene_health=SceneHealth();self.pending_guidance=None;self.guidance_busy=False
        self.visual_alert_episode=0;self.visual_loss_open=False
        self.guidance_failures={};self.guidance_retry_at=0.
        self.visual_delivery=None;self.visual_delivery_attempts={}
        self.id=uuid.uuid4().hex;self.epoch=1;self.sequence=0
        self.detail_request=None;self.details=[];self.detail_event=asyncio.Event()
        self.reference_checked=False
        self.region=None if self.preview_only else Region()
        self.overview=None;self.manual_roi=False;self.last_model_notice=-100.
        self.last_preview=-1.;self.last_tick=0.;self.sent=0;self.last_detail=-100.
        self.send_lock=asyncio.Lock();self.audio_tasks=set()
        self.logdir=ROOT/'var/sessions'/self.id;self.logdir.mkdir(parents=True,exist_ok=True)
        (self.logdir/'session.json').write_text(json.dumps({'username':username,'session':self.id,'started_at':time.time(),'version':__version__,
            'recipe':asdict(recipe),'client':client_settings or {},
            'models':({'mode':'preview','rtc':rtc_voice.PROTOCOL_ID} if self.preview_only else
                      {'mode':'omni','voice':'麦麦','visual':'resident_workflow'} if self.omni_stage else
                      {'qwen':self.vision.model,'knowline':'KnowLine-35B-A3B-Gen1','tts':self.speech.model,'voice':self.speech.voice})},ensure_ascii=False))
        self.stats={'previews':0,'details':0,'bytes':0,'inferences':0,'stale_results':0}
    async def send(self,value):
        if self.active and self.ws is not None:
            async with self.send_lock:
                if self.ws is not None:await self.ws.send_json(value)
    def log(self,file,value):
        with (self.logdir/file).open('a') as f:f.write(json.dumps(value,ensure_ascii=False)+'\n')
    def schedule_rtc_caption(self, text, callback_id):
        if (not self.active or self.preview_only or self.voice_transport != 'rtc'
                or not isinstance(text, str) or not text.strip()
                or not isinstance(callback_id, str) or not 0 < len(callback_id) <= 160):
            return
        epoch = self.epoch
        seen = getattr(self, '_rtc_caption_callbacks', {})
        if seen.get(callback_id) == epoch:
            return
        if len(seen) >= 64:
            seen.pop(next(iter(seen)))
        seen[callback_id] = epoch
        self._rtc_caption_callbacks = seen
        sequence = getattr(self, '_rtc_caption_sequence', 0) + 1
        self._rtc_caption_sequence = sequence

        async def deliver():
            try:
                async with self.send_lock:
                    if (self.active and self.ws is not None and self.epoch == epoch
                            and self._rtc_caption_sequence == sequence):
                        await self.ws.send_json({'type': 'rtc_user_caption', 'session': self.id,
                            'epoch': epoch, 'sequence': sequence, 'text': text.strip()[:2000]})
            except (OSError, RuntimeError, WebSocketDisconnect):
                # Closing a tab between the epoch check and the send only affects captions.
                return
        task = asyncio.create_task(deliver())
        self.audio_tasks.add(task)
        task.add_done_callback(self.audio_tasks.discard)

    def visual_evidence_summary(self):
        if self.preview_only or self.choosing_bean:
            return {'status':'choose_bean' if self.choosing_bean else 'preview','fresh':False,'revision':0}
        snapshot, age, fresh = self.rtc_observation.evidence(self)
        facts = snapshot['facts'] if snapshot else {}
        return {
            'status': 'fresh' if fresh else 'stale' if snapshot else 'unknown',
            'fresh': fresh,
            'revision': self.rtc_observation.revision,
            'age_seconds': round(age, 3) if age is not None else None,
            **{k: facts.get(k, 'unknown') for k in ('visible', 'apparatus', 'flow', 'surface', 'carafe_liquid', 'assembly')},
        }
    def log_voice_session(self, event, **fields):
        if self.preview_only:
            return
        limits={'transcript':2000,'reply':1200,'text':1200,'turn':80,'reason':160,'source':40,
                'route':40,'action':80,'stage':40,'progress_id':160,'playback_id':120,
                'utterance_kind':40,'key':80,'ai_status':40,'bean_id':100,'previous_bean_id':100,
                'association':40,'utterance_id':120,'pcm_association':40,'node':64,'status':32,'phase':40}
        record={
            'event':str(event)[:80],
            'session':self.id,
            'epoch':self.epoch,
            'at':time.time(),
            'clock':round(self.coach.clock,3),
            'phase':'choose_bean' if self.choosing_bean else self.coach.phase.value,
            'phase_since':None if self.choosing_bean else round(self.coach.phase_since,3),
            'bean_id':self.selected_bean['id'] if self.selected_bean else None,
            'visual':self.visual_evidence_summary(),
        }
        bounded_ms={'elapsed_ms','wait_to_submit_ms','submit_to_play_ms','wait_to_play_ms',
                    'state_to_submitted_ms','state_to_playing_ms','state_to_completed_ms',
                    'position_ms','asr_final_to_playback_receipt_ms','playback_duration_ms',
                    'first_pcm_to_playback_receipt_ms'}
        for key,value in fields.items():
            if value is None:
                continue
            if key in limits and isinstance(value,str):
                record[key]=value[:limits[key]]
            elif key=='turn' and type(value) is int and 0<=value<=1000000:
                record[key]=value
            elif key in bounded_ms and type(value) in (int,float) and math.isfinite(value) and 0<=value<=86400000:
                record[key]=round(value,1) if isinstance(value,float) else value
            elif key=='audio_bytes' and type(value) in (int,float) and math.isfinite(value) and 0<=value<=100000000:
                record[key]=round(value)
            elif key=='attempt' and type(value) is int and 0<=value<=10:
                record[key]=value
            elif key in ('accepted','selected','auto_announce','choosing_bean') and type(value) is bool:
                record[key]=value
            elif key=='revision' and type(value) is int and 0<=value<=1_000_000:
                record[key]=value
        try:
            self.log('voice-session.jsonl', record)
        except OSError:
            pass
    def log_bean_dialogue(self, event, **fields):
        if not self.experience:
            return
        limits={'transcript':300,'reply':1200,'turn':80,'reason':160,'source':40,
                'method':40,'classifier_reason':160,'intent':40,'bean_id':100,'proposal_id':100,'reference':40}
        record={'event':str(event)[:80],'session':self.id,'epoch':self.epoch,'at':time.time()}
        for key,value in fields.items():
            if key=='transcript' and isinstance(value,str) and event=='asr_transcript':
                record[key]=value.encode('utf-8')[:32768].decode('utf-8',errors='ignore')
            elif key in limits and isinstance(value,str):
                record[key]=value[:limits[key]]
            elif key in ('epoch','version','elapsed_ms') and type(value) in (int,float) and math.isfinite(value):
                record[key]=value
            elif key in ('selected','has_speech','choosing_bean') and type(value) is bool:
                record[key]=value
        configured=os.getenv('COFFEE_BEAN_DIALOGUE_LOG_DIR','').strip()
        directory=Path(configured) if configured else self.logdir
        path=directory/(self.id+'.jsonl' if configured else 'bean-dialogue.jsonl')
        try:
            directory.mkdir(parents=True,exist_ok=True,mode=0o700)
            if directory.is_symlink():
                return
            directory.chmod(0o700)
            flags=os.O_CREAT|os.O_APPEND|os.O_WRONLY|getattr(os,'O_NOFOLLOW',0)
            with os.fdopen(os.open(path,flags,0o600),'a') as output:
                os.fchmod(output.fileno(),0o600)
                output.write(json.dumps(record,ensure_ascii=False)+'\n')
        except (OSError,ValueError,TypeError):
            pass

    async def begin_bean_turn(self, turn, epoch):
        async with self.bean_selection_lock:
            if not self.active or self.epoch!=epoch or not self.choosing_bean:
                return None
            if turn in self.bean_turn_versions:
                version=self.bean_turn_versions[turn]
                return version if version==self.bean_turn_version else None
            self.bean_turn_version+=1
            self.bean_turn_versions[turn]=self.bean_turn_version
            if len(self.bean_turn_versions)>64:
                oldest=next(iter(self.bean_turn_versions))
                self.bean_turn_versions.pop(oldest)
                self.bean_turn_replies.pop(oldest,None)
            return self.bean_turn_version

    async def set_bean_proposal(self, proposal, reply, *, epoch, turn, version, transcript=None, intent=None, playful=False):
        async with self.bean_selection_lock:
            if (not self.active or self.epoch!=epoch or not self.choosing_bean
                    or self.bean_turn_version!=version):
                return False
            if playful:
                if self.bean_refusal_joke_used:
                    return False
                self.bean_refusal_joke_used=True
            self.bean_proposal=proposal
            self.bean_turn_replies[turn]=reply
            if isinstance(transcript,str) and turn not in {row['turn'] for row in self.bean_dialogue_context}:
                row={'turn':turn,'user':transcript,'assistant':reply}
                if intent is not None:row['intent']=intent
                self.bean_dialogue_context.append(row)
            return True

    async def choose_bean(self, identifier, *, epoch=None, turn=None, version=None):
        bean=selected_bean(identifier)
        async with self.bean_selection_lock:
            if not self.active or (epoch is not None and epoch!=self.epoch):
                return False
            if version is not None and version!=self.bean_turn_version:
                return False
            if not self.experience or not self.choosing_bean:
                return False
            source='voice' if turn else 'page'
            self.selected_bean=bean
            self.bean_opening=bean_opening(bean)
            self.log_bean_dialogue('bean_committed',bean_id=bean['id'],turn=turn,source=source,selected=True)
            self.choosing_bean=False
            self.bean_selected_pending=True
            self.bean_selected_source=source
            self.bean_proposal=None
            self.frames.clear();self.details.clear();self.overview=None
            self.last_preview=-1.;self.last_tick=0.
            self.rtc_observation=rtc_voice.ObservationState()
            self.scene_health=SceneHealth()
            self.rtc_progress_versions={
                k:v for k,v in self.rtc_progress_versions.items()
                if k.startswith('opening:') and v.get('epoch')==self.epoch
            }
            if source=='page':
                self.register_rtc_progress({
                    'id':'opening:'+self.id+':bean','phase':self.coach.phase.value,
                    'epoch':self.epoch,'instruction':self.bean_opening,'auto_announce':True,
                    'next_action':{'key':'place_dripper'},
                })
            self.coach.history.clear()
            self.log('selection.jsonl',{'event':'bean_selected','bean_id':bean['id'],
                'source':source,'epoch':self.epoch,'at':time.time(),'opening':self.bean_opening})
            self.log_voice_session('bean_selected',bean_id=bean['id'],source=source,turn=turn,selected=True)
            if turn:self.bean_selection_turns[turn]=bean['id']
            await self.publish()
            return True

    def bean_change_allowed(self):
        preparation = {'acquire', 'dripper', 'paper', 'rinse', 'discard_rinse', 'grounds'}
        return bool(self.active and (self.experience or getattr(self, 'omni_voice', False)) and not self.choosing_bean
                    and self.coach.phase.value in preparation
                    and not self.coach.powder_added and self.coach.pour_count == 0
                    and self.coach.pour_started is None
                    and not self.coach.observed_steps.get('grounds')
                    and not any(row.apparatus in ('grounds', 'unfiltered')
                                or row.objects.get('grounds') == 'present'
                                for row in self.coach.history))

    async def replace_bean(self, identifier, *, epoch, turn, source='voice', expected_revision=None):
        bean = selected_bean(identifier)
        async with self.bean_selection_lock:
            if not self.active or self.epoch != epoch or self.choosing_bean:
                return False
            if turn in self.bean_selection_turns:
                return (self.bean_selection_turns[turn] == identifier
                        and self.selected_bean['id'] == identifier)
            if expected_revision is not None and expected_revision != getattr(self, 'bean_selection_revision', 0):
                return False
            if not self.bean_change_allowed():
                return False
            previous = self.selected_bean
            if not previous or previous['id'] == identifier:
                return bool(previous)
            self.selected_bean = bean
            self.bean_opening = bean_opening(bean)
            self.bean_selection_revision = getattr(self, 'bean_selection_revision', 0) + 1
            self.bean_selected_source = source
            self.bean_proposal = None
            self.bean_selection_turns[turn] = identifier
            self.log('selection.jsonl', {'event': 'bean_replaced', 'previous_bean_id': previous['id'],
                'bean_id': identifier, 'source': source, 'epoch': epoch, 'turn': turn, 'at': time.time()})
            self.log_voice_session('bean_replaced', bean_id=identifier, previous_bean_id=previous['id'],
                                   source=source, turn=turn, selected=True)
            await self.publish()
            return True

    async def restart_cup(self, identifier=None, *, epoch, turn, source='voice'):
        bean = selected_bean(identifier) if identifier is not None else None
        async with self.bean_selection_lock:
            if not self.active or self.epoch != epoch:
                return False
            token = identifier or '__choose_bean__'
            if turn in self.bean_selection_turns:
                return self.bean_selection_turns[turn] == token
            self.bean_selection_revision = getattr(self, 'bean_selection_revision', 0) + 1
            self.coach = Coach(self.coach.recipe)
            self.omni_visual = None
            self.omni_preparation_override = None
            self.omni_workflow_paused = False
            self.brew_timing_recorded = False
            self.bean_proposal = None
            self._omni_bean_offer = None
            self._omni_restart_offer = None
            if getattr(self, '_omni_preparation', None) is not None:
                self._omni_preparation = None
            self._omni_prep_offer = None
            self._omni_prep_units = {}
            if hasattr(self, 'bean_selected_pending'):
                self.bean_selected_pending = False
            if hasattr(self, 'first_pour_source_t'):
                self.first_pour_source_t = None
            if hasattr(self, 'sent'):
                self.sent = 0
            frames = getattr(self, 'frames', None)
            if hasattr(frames, 'clear'):
                frames.clear()
            details = getattr(self, 'details', None)
            if hasattr(details, 'clear'):
                details.clear()
            if hasattr(self, 'overview'):
                self.overview = None
            observation = getattr(self, 'rtc_observation', None)
            if isinstance(observation, rtc_voice.ObservationState):
                self.rtc_observation = rtc_voice.ObservationState()
            previous = self.selected_bean
            if identifier is None:
                self.selected_bean = None
                self.choosing_bean = True
                self.bean_opening = None
                self.bean_selected_source = None
            else:
                self.selected_bean = bean
                self.choosing_bean = False
                self.bean_opening = bean_opening(bean)
                self.bean_selected_source = source
            self.bean_selection_turns[turn] = token
            previous_id = previous['id'] if isinstance(previous, dict) else None
            bean_id = bean['id'] if bean else None
            self.log('selection.jsonl', {'event': 'cup_restarted', 'previous_bean_id': previous_id,
                'bean_id': bean_id, 'choosing_bean': self.choosing_bean,
                'revision': self.bean_selection_revision, 'source': source, 'epoch': epoch,
                'turn': turn, 'at': time.time()})
            self.log_voice_session('cup_restarted', bean_id=bean_id, previous_bean_id=previous_id,
                                   choosing_bean=self.choosing_bean, revision=self.bean_selection_revision,
                                   source=source, turn=turn)
            await self.send({'type': 'cup_restarted', 'bean': self.selected_bean,
                             'choosing_bean': self.choosing_bean, 'revision': self.bean_selection_revision,
                             'source': source, 'opening': self.bean_opening})
            await self.publish()
            return True

    def record_brew_timing(self, value):
        seconds=value.get('seconds')
        if (self.brew_timing_recorded or self.coach.phase.value!='done' or not self.selected_bean
                or value.get('bean_id')!=self.selected_bean['id']
                or type(seconds) not in (int,float) or not math.isfinite(seconds)
                or not 0<=seconds<=86400 or value.get('source') not in ('camera','replay')):
            return
        split={}
        preparation=value.get('preparation_seconds')
        first=getattr(self,'first_pour_source_t',None)
        if (value['source']=='camera' and first is not None
                and type(preparation) in (int,float) and math.isfinite(preparation)
                and first<=preparation<=seconds):
            split={'preparation_seconds':round(preparation,3),
                   'brewing_seconds':round(seconds-preparation,3),
                   'first_pour_source_t':first}
        self.brew_timing_recorded=True
        self.log('timing.jsonl',{'event':'selection_to_completion','seconds':round(seconds,3),
                                'source':value['source'],'bean_id':self.selected_bean['id'],
                                'reported_by':'client','phase':'done','received_at':time.time(),**split})

    def capture_first_pour(self, events):
        if self.first_pour_source_t is not None:return
        for event in events:
            evidence=event.evidence_t
            if (event.kind=='pour' and event.key=='started'
                    and event.payload.get('number')==1
                    and type(evidence) in (int,float) and math.isfinite(evidence)
                    and 0<=evidence<=self.coach.clock):
                self.first_pour_source_t=evidence
                return

    def register_rtc_progress(self, marker):
        if not marker or marker['id'] in self.rtc_progress_versions:
            return
        if len(self.rtc_progress_versions) >= 24:
            del self.rtc_progress_versions[next(iter(self.rtc_progress_versions))]
        action = marker.get('next_action') or {}
        self.rtc_progress_versions[marker['id']] = {
            'phase':marker['phase'], 'epoch':marker['epoch'], 'action':action.get('key'),
            'instruction':marker.get('instruction'), 'auto_announce':marker.get('auto_announce'),
            'created_monotonic':time.monotonic(), 'stages':set(), 'holds':set(), 'turns':{},
        }
        self.rtc_progress_receipt(marker['id'], 'state')

    def rtc_progress_receipt(self, identifier, stage, *, turn=None, source=None, attempt=None,
                             reason=None, ai_status=None, wait_to_submit_ms=None,
                             submit_to_play_ms=None, wait_to_play_ms=None):
        if not isinstance(identifier, str) or not isinstance(stage, str):
            return
        record = self.rtc_progress_versions.get(identifier)
        if record is None:
            return
        fields = {}
        stages = record['stages']
        if turn is not None or source is not None or attempt is not None:
            if (type(turn) is not int or not 0 < turn <= 1000000 or source not in ('proactive','question')
                    or type(attempt) is not int or not 0 <= attempt <= 2):
                return
            turns = record['turns']
            if turn not in turns and len(turns) >= 8:
                return
            entry = turns.setdefault(turn, {'source':source, 'attempt':attempt, 'stages':set()})
            if entry['source'] != source or entry['attempt'] != attempt:
                return
            stages = entry['stages']
            fields = {'turn':turn, 'source':source, 'attempt':attempt}
        clean_reason = reason.strip()[:120] if isinstance(reason, str) and reason.strip() else None
        clean_status = ai_status.strip()[:40] if isinstance(ai_status, str) and ai_status.strip() else None
        if stage == 'held':
            if not clean_reason or len(record['holds']) >= 32:
                return
            hold_key = (fields.get('turn'), clean_reason, clean_status)
            if hold_key in record['holds']:
                return
            record['holds'].add(hold_key)
        else:
            if stage in stages:
                return
            stages.add(stage)
        if clean_reason:
            fields['reason'] = clean_reason
        if clean_status:
            fields['ai_status'] = clean_status
        for metric_key, metric_val in (('wait_to_submit_ms', wait_to_submit_ms),
                                       ('submit_to_play_ms', submit_to_play_ms),
                                       ('wait_to_play_ms', wait_to_play_ms)):
            if type(metric_val) in (int, float) and math.isfinite(metric_val) and 0 <= metric_val <= 3600000:
                fields[metric_key] = round(metric_val)
        elapsed_ms = round(max(0., (time.monotonic() - record['created_monotonic']) * 1000))
        if stage == 'submitted':
            fields['state_to_submitted_ms'] = elapsed_ms
        elif stage == 'playing':
            fields['state_to_playing_ms'] = elapsed_ms
        elif stage in ('completed', 'covered'):
            fields['state_to_completed_ms'] = elapsed_ms
        try:
            self.log('rtc-progress.jsonl', {'id':identifier, 'phase':record['phase'], 'epoch':record['epoch'],
                                            'action':record['action'], 'stage':stage, 't':self.coach.clock,
                                            'received_at':time.time(), **fields})
        except OSError:
            pass
        self.log_voice_session('progress_receipt', progress_id=identifier, action=record['action'],
                               stage=stage, text=record.get('instruction'),
                               auto_announce=record.get('auto_announce'), **fields)

    def visual_changed(self, previous):
        health=self.scene_health.snapshot()
        if health['revision']==previous['revision']:
            return
        self._visual_mcp_cache=None
        self._visual_mcp_observation=None
        self.pending_guidance=None
        self.visual_delivery=None
        if self.proactive_task and not self.proactive_task.done():
            self.proactive_task.cancel()
        spatial_issue=health['reason'] in ('camera_moved','camera_unavailable')
        if spatial_issue:
            self.coach.history.clear()
            if self.vision is not None:
                self.region=Region()
                self.manual_roi=False
                self.vision.overviews.clear()
                self.vision.carafe_anchor=None
                self.region.last_ground=-100.
            if self.coach.pour_started is not None:
                self.coach.pour_interval_unknown=True
        if health['status']=='ok':
            self.visual_loss_open=False
        if health['status']=='lost':
            if not self.visual_loss_open:
                self.visual_alert_episode+=1
                self.visual_loss_open=True
            self.queue_visual_alert()
        self.log('visual-health.jsonl',health)

    def queue_visual_alert(self):
        health=self.scene_health.snapshot()
        key=('visual',self.visual_alert_episode)
        if health['status']!='lost' or key in self.proactive_phases:
            return
        if self.visual_delivery_attempts.get(key,0)>=3:
            return
        event=Event(self.coach.clock,'speech','visual_alert',self.coach.phase.value,
                    '当前画面异常，请根据视觉工具结果提醒用户调整画面。')
        self.pending_guidance=(key,event)

    def refresh_visual_delivery(self):
        record=self.visual_delivery
        if record is None:
            return
        if (record['signature']!=dialogue_signature(self) or record['turn']!=self.dialogue_generation
                or time.monotonic()>=record['deadline']):
            self.visual_delivery=None
            self.queue_visual_alert()

    def visual_playback(self,value):
        record=self.visual_delivery
        if record is None or value.get('visual_alert_id')!=record['id']:
            return
        if record['signature']!=dialogue_signature(self) or record['turn']!=self.dialogue_generation:
            self.visual_delivery=None
            self.queue_visual_alert()
            return
        state=value.get('state')
        if state=='started':
            record['status']='playing'
            record['deadline']=time.monotonic()+60.
        elif state=='ended' and record['status']=='playing':
            self.proactive_phases.add(record['key'])
            self.visual_delivery=None
            if self.pending_guidance and self.pending_guidance[0]==record['key']:
                self.pending_guidance=None
        elif state in ('interrupted','obsolete','failed','stopped','expired','discarded'):
            self.visual_delivery=None
            self.guidance_retry_at=time.monotonic()+1.
            self.queue_visual_alert()
        self.start_guidance()

    def guidance_key(self,event):
        phase=(self.coach.phase.value,self.coach.phase_since)
        if event.key in ('early','extra','overflow','tipped','missing_paper','missing_grounds'):
            return ('correction',*phase,event.key)
        return phase

    def guidance_valid(self,event,key):
        if event.key=='visual_alert':
            return self.scene_health.snapshot()['status']=='lost' and key==('visual',self.visual_alert_episode)
        if key!=self.guidance_key(event) or not self.coach.reminder_valid(event):
            return False
        return self.coach.phase.value!='pouring' or key[0]=='correction'

    def start_guidance(self):
        self.refresh_visual_delivery()
        if self.visual_delivery is not None:
            return
        if (not self.pending_guidance or not self.active or self.ws is None
                or self.voice_active or self.guidance_busy or self.resume_needs_confirmation):
            return
        key,event=self.pending_guidance
        if key[0]=='visual':
            if (self.scene_health.snapshot()['status']!='lost'
                    or key[1]!=self.visual_alert_episode
                    or self.visual_delivery_attempts.get(key,0)>=3):
                self.pending_guidance=None
                return
            if event.phase!=self.coach.phase.value:
                self.queue_visual_alert()
                key,event=self.pending_guidance
        elif not self.guidance_valid(event,key):
            self.pending_guidance=None
            return
        if self.guidance_failures.get(key,0)>=2 or time.monotonic()<self.guidance_retry_at:
            return
        if key in self.proactive_phases:
            self.pending_guidance=None
            return
        self.guidance_busy=True
        task=asyncio.create_task(self.speak_proactive(event,key))
        self.proactive_task=task
        self.audio_tasks.add(task)
        task.add_done_callback(self.guidance_done)

    def guidance_done(self,task):
        self.audio_tasks.discard(task)
        if self.proactive_task is not task:
            return
        self.proactive_task=None
        self.guidance_busy=False
        if self.active and not self.voice_active and self.pending_guidance:
            delay=max(0.,self.guidance_retry_at-time.monotonic())
            asyncio.get_running_loop().call_later(delay,self.start_guidance)

    async def apply_omni_visual_state(self, projection):
        if not self.active or not self.omni_stage or self.choosing_bean:
            return
        coach=self.coach
        phase=Phase(projection['phase'])
        previous=coach.phase
        coach.clock=max(coach.clock,self.last_tick)
        if phase!=previous:
            coach.phase=phase
            coach.phase_since=coach.clock
        active_round=projection.get('round') if phase==Phase.POURING else None
        coach.pour_count=max(coach.pour_count,projection['pours'],active_round or 0)
        if phase==Phase.POURING:
            if previous!=Phase.POURING:coach.pour_started=coach.clock
            if self.first_pour_source_t is None:self.first_pour_source_t=coach.clock
        else:
            coach.pour_started=None
        if phase==Phase.WAIT:
            remaining=projection.get('remaining')
            if remaining is not None:
                deadline=coach.clock+max(0.,remaining)
                coach.deadline=min(coach.deadline,deadline) if coach.deadline is not None else deadline
        else:
            coach.deadline=None
        if projection.get('status')=='completed':
            step={'setup':'dripper','paper':'paper','rinse':'rinse','discard':'rinse_discarded',
                  'grounds':'grounds','finish':'finish'}.get(projection.get('node'))
            if step:
                coach.observed_steps[step]='observed'
            if step=='rinse':
                coach.rinsed=coach.quality_confirmed=True
                coach.pending_actions.discard('paper_checked')
            if step=='rinse_discarded':
                coach.disposal_confirmed=True
        if phase in (Phase.FIRST,Phase.POURING,Phase.WAIT,Phase.NEXT,Phase.BETWEEN,Phase.DRAIN,Phase.DONE):
            coach.powder_added=True
            coach.voice_preparation_pending=False
            coach.pending_actions.discard('paper_checked')
        # Only the server's native run may progress this display; the browser
        # clock updates the countdown but never decides a physical transition.
        proof=projection.get('observation') or projection.get('proof')
        prior=(self.omni_visual or {}).get('proof')
        if proof and proof != prior:
            self.omni_visual={'proof':proof,'received':time.monotonic(),'node':projection.get('node')}
            coach.last_observed=coach.clock
            coach.last_visible=coach.clock
            self.stats['inferences']+=1
        self.log('omni-visual.jsonl',{'phase':phase.value,'received_at':time.time(),**projection})
        await self.publish()

    async def publish(self):
        if self.preview_only:return
        if self.choosing_bean:
            state=self.coach.snapshot()
            state.update(phase='choose_bean',label='选择咖啡豆',bean=None,choosing_bean=True,
                         bean_selection_revision=getattr(self,'bean_selection_revision',0),
                         bean_change_allowed=False,connection_gap=False,timer=None,
                         rtc_progress=None,valid_reminders=[])
            await self.send({'type':'state','state':state,'stats':self.stats})
            return
        first_event=self.sent
        events=self.coach.events[first_event:];self.sent=len(self.coach.events)
        self.capture_first_pour(events)
        signature=rtc_voice.state_signature(self)
        state=self.coach.snapshot();state['first_pour_source_t']=self.first_pour_source_t;state['bean']=self.selected_bean;state['bean_selection_source']=self.bean_selected_source;state['bean_selection_revision']=getattr(self,'bean_selection_revision',0);state['bean_change_allowed']=self.bean_change_allowed();state['choosing_bean']=False;state['connection_gap']=self.resume_needs_confirmation
        if self.bean_selected_pending:state['bean_selection_opening']=self.bean_opening
        state['observation_age']=max(0.,self.coach.clock-self.coach.last_observed) if self.coach.last_observed>=0 else None
        if self.omni_stage:
            state['visual_source']='omni_resident'
            state['omni_workflow_paused']=self.omni_workflow_paused
            state['valid_reminders']=[]
        live_guide=live_guide_enabled() and self.voice_transport!='rtc'
        if live_guide:
            state['visual_health']=self.scene_health.snapshot()
            state['proactive_context']={'phase_since':self.coach.phase_since,'turn':self.dialogue_generation,
                                       'visual_revision':state['visual_health']['revision']}
        elif live_guide_enabled() or self.voice_transport=='rtc':
            state['proactive_context']={'phase_since':self.coach.phase_since,'turn':self.dialogue_generation}
        if self.voice_transport == 'rtc':
            state['rtc_progress'] = (None if self.omni_voice or self.bean_selected_pending
                                     else self.rtc_observation.progress(self, state))
            self.register_rtc_progress(state['rtc_progress'])
        await self.send({'type':'state','state':state,'stats':self.stats})
        for index,event in enumerate(events,start=first_event):
            if event.kind=='speech' and self.voice_transport=='rtc':
                if not self.omni_voice:await self.send_rtc_guidance(event,index,signature)
                continue
            self.log('events.jsonl',event.dict())
            await self.send({'type':'event','event':event.dict()})
            if event.kind!='speech':
                continue
            if not live_guide:
                task=asyncio.create_task(self.speak(event))
                self.audio_tasks.add(task);task.add_done_callback(self.audio_tasks.discard)
                continue
            health=self.scene_health.snapshot()
            if health['status']!='ok' and event.key!='start':
                continue
            key=self.guidance_key(event)
            if not self.guidance_valid(event,key):
                continue
            if self.pending_guidance and self.pending_guidance[0][0]!='visual':
                pending_key,pending_event=self.pending_guidance
                if not self.guidance_valid(pending_event,pending_key):
                    self.pending_guidance=None
            if key not in self.proactive_phases and not (
                    self.pending_guidance and (self.pending_guidance[0][0]=='visual'
                    or self.pending_guidance[0][0]=='correction' and key[0]!='correction'
                    or self.pending_guidance[1].key in ('overflow','tipped')
                    and event.key not in ('overflow','tipped'))):
                self.pending_guidance=(key,event)
        if live_guide:
            self.start_guidance()
    async def send_rtc_guidance(self,event,index,signature):
        # The state was sent first. Recheck under the same delivery lock so a
        # phase/connection change while waiting cannot emit an obsolete cue.
        async with self.send_lock:
            if (self.preview_only or self.choosing_bean or self.voice_transport!='rtc' or not self.active or self.ws is None
                    or self.resume_needs_confirmation or self.coach.transport_stale
                    or rtc_voice.state_signature(self)!=signature
                    or event.kind!='speech' or event.key=='start'
                    or not 0<=index<len(self.coach.events) or self.coach.events[index] is not event
                    or event.key not in SAY or event.text!=SAY[event.key]
                    or not isinstance(event.text,str) or not 1<=len(event.text)<=160
                    or event.phase!=self.coach.phase.value
                    or event.t<self.coach.phase_since-.001
                    or not -.001<=self.coach.clock-event.t<8
                    or not self.coach.reminder_valid(event)
                    or type(event.priority) is not int or not 0<=event.priority<=3):
                return
            await self.ws.send_json({'type':'rtc_guidance','guidance':{
                'id':f'rtc:{self.epoch}:{index}','session':self.id,'epoch':self.epoch,
                'key':event.key,'text':event.text,'phase':self.coach.phase.value,
                'phase_since':self.coach.phase_since,'expires_at':event.t+8,
                'priority':event.priority}})

    async def speak_proactive(self,event,key=None):
        if self.preview_only or self.voice_transport=='rtc':return
        try:
            if self.resume_needs_confirmation or self.voice_active:return
            signature=dialogue_signature(self);generation=self.dialogue_generation
            health=self.scene_health.snapshot()
            def check():
                if (not self.active or self.ws is None or self.voice_active or self.dialogue_generation!=generation
                        or dialogue_signature(self)!=signature
                        or key is not None and not self.guidance_valid(event,key)):
                    raise asyncio.CancelledError()
            check()
            answer,_=await guide_respond(self,event.text,proactive=True,check=check)
            check()
            if answer:
                result=await self.speech.synthesize(answer)
                check()
                spoken=replace(event,text=answer,t=self.coach.clock,phase=self.coach.phase.value,payload={
                    'proactive':True,'phase_since':self.coach.phase_since,'turn':generation,
                    'pours':self.coach.pour_count,'pending_actions':sorted(self.coach.pending_actions),
                    'visual_revision':health['revision'],'visual_alert':event.key=='visual_alert',
                })
                if key is not None and key[0]=='correction':
                    spoken.payload['correction']=True
                if event.key=='visual_alert':
                    delivery_id=uuid.uuid4().hex
                    spoken.payload['visual_alert_id']=delivery_id
                    self.visual_delivery_attempts[key]=self.visual_delivery_attempts.get(key,0)+1
                    self.visual_delivery={'id':delivery_id,'key':key,'signature':signature,
                                          'status':'queued','turn':generation,'deadline':time.monotonic()+60.}
                self.log('speech.jsonl',{'event':spoken.dict(),'audio':result,'ready_at':self.coach.clock})
                await self.send({'type':'speech','event':spoken.dict(),'audio':result,
                                 'expires_at':self.coach.clock+(60 if event.key=='visual_alert' else 12)})
                remember(self,'当前步骤提醒',answer)
            if key is not None and event.key!='visual_alert':
                self.proactive_phases.add(key)
                if self.pending_guidance and self.pending_guidance[0]==key:
                    self.pending_guidance=None
        except asyncio.CancelledError:raise
        except Exception as exc:
            if self.visual_delivery and self.visual_delivery['key']==key:
                self.visual_delivery=None
            if key is not None:
                self.guidance_failures[key]=self.guidance_failures.get(key,0)+1
                self.guidance_retry_at=time.monotonic()+1.
            self.log('dialogue.jsonl',{'kind':'proactive_error','error':type(exc).__name__,'phase':self.coach.phase.value})

    async def speak(self,event):
        if self.preview_only or self.voice_transport=='rtc':return
        try:
            if self.resume_needs_confirmation:return
            result=await self.speech.synthesize(event.text)
            # Revalidate every priority: a resolved safety reminder can be stale too.
            if not self.active or self.ws is None or not self.coach.reminder_valid(event):return
            if self.coach.clock-event.t>8:return
            self.log('speech.jsonl',{'event':event.dict(),'audio':result,'ready_at':self.coach.clock})
            await self.send({'type':'speech','event':event.dict(),'audio':result,'expires_at':event.t+8})
        except asyncio.CancelledError:raise
        except Exception as exc:
            await self.send({'type':'notice','text':'语音暂不可用，请查看屏幕提示。','code':type(exc).__name__})
    async def worker(self):
        if self.preview_only:return
        processed=-1.
        while self.active:
            await self.signal.wait();self.signal.clear()
            if self.choosing_bean:continue
            if self.voice_active:
                # Pause every new visual model cycle, including ROI localization.
                # Frames arriving during the voice turn are deliberately skipped.
                if self.frames:
                    processed=max(processed,self.frames[-1].t)
                continue
            if self.overview and self.overview.t>self.region.last_attempt and not self.manual_roi:
                full=self.overview
                try:await asyncio.to_thread(self.region.update,full.jpeg,full.t,full.frame_id)
                except Exception as exc:
                    self.region.box=None;self.region.last_attempt=full.t
                    self.log('errors.jsonl',{'error':'detector:'+type(exc).__name__,'t':full.t})
                if (not self.region.grounded and full.t-self.region.last_ground>=4) or full.t-self.region.last_ground>=20:
                    self.region.last_ground=full.t
                    try:
                        async with model_slot:box=await self.vision.locate(full)
                        self.region.ground(box,full.t,full.frame_id)
                    except Exception as exc:
                        self.log('errors.jsonl',{'error':'roi:'+type(exc).__name__,'t':full.t})
                        if full.t-self.last_model_notice>=10:
                            self.last_model_notice=full.t
                            await self.send({'type':'notice','text':'视觉模型暂时不可用，正在等待恢复。已开始的计时会继续。'})
                if not self.manual_roi:await self.send(self.region.message(full.t))
                self.log('roi.jsonl',self.region.audit)
            if self.resume_needs_confirmation or not self.frames or self.frames[-1].t<=processed:continue
            frames=list(self.frames)[-4:];anchor=frames[-1].t
            if self.region.box and frames[-1].roi is None:continue
            try:
                async with model_slot:
                    # Queue age is checked before consuming GPU time.
                    if self.coach.clock-anchor>3:continue
                    if self.overview and 0<=anchor-self.overview.t<=4:
                        frames[-1].overview_jpeg=self.overview.jpeg
                        frames[-1].overview_t=self.overview.t
                        frames[-1].overview_id=self.overview.frame_id
                    visual_signature=rtc_voice.state_signature(self)
                    live_guide=live_guide_enabled() and self.voice_transport!='rtc'
                    health_revision=self.scene_health.snapshot()['revision'] if live_guide else None
                    observation_scope=(self.epoch,self.coach.phase,self.coach.phase_since)
                    obs,need=await self.vision.decide(frames,phase=self.coach.phase.value)
                    apparatus_overview=None
                    full=self.overview
                    phase=self.coach.phase.value
                    negative=any(obs.objects.get(key)=='absent' for key in ('carafe','dripper')) or obs.visible=='absent'
                    confirming=live_guide and self.scene_health.snapshot()['reason']=='apparatus_missing'
                    if (live_guide and not self.voice_active and obs.roi is not None
                            and phase not in ('discard_rinse','drawdown','done')
                            and (negative or confirming) and full is not None
                            and 0<=obs.t-full.t<=3 and self.coach.clock-anchor<=3
                            and health_revision==self.scene_health.snapshot()['revision']):
                        apparatus_overview=await self.vision.confirm_apparatus_overview(full)
                    if self.voice_active:
                        # A voice turn began while this visual cycle was already
                        # running. Drop its result so it cannot change state or
                        # contend for the shared Qwen follow-up.
                        processed=anchor
                        continue
                processed=anchor;self.stats['inferences']+=1
                if live_guide and (health_revision!=self.scene_health.snapshot()['revision']
                        or observation_scope!=(self.epoch,self.coach.phase,self.coach.phase_since)):
                    self.stats['stale_results']+=1
                    continue
                if self.coach.clock-obs.t>5:
                    self.stats['stale_results']+=1;continue
                same_visual_context=visual_signature==rtc_voice.state_signature(self)
                if live_guide:
                    previous=self.scene_health.snapshot()
                    self.scene_health.feed_observation(obs,self.coach.phase.value,apparatus_overview=apparatus_overview)
                    self.visual_changed(previous)
                    health=self.scene_health.snapshot()
                    ordinary_uncertainty=health['status']=='checking' and health['reason'] in (None,'judgment_unavailable')
                    if health['status']=='ok' or ordinary_uncertainty and obs.visible=='clear':
                        self.coach.observe(obs,max(self.coach.clock,obs.t+obs.latency))
                    else:
                        self.coach.tick(max(self.coach.clock,obs.t+obs.latency))
                    self._visual_mcp_observation=obs
                    self._visual_mcp_observation_signature=(self.epoch,self.coach.phase.value,self.coach.phase_since)
                    self._visual_mcp_cache=((self.epoch,self.coach.phase.value,self.coach.phase_since),
                                            obs,time.monotonic())
                else:
                    self.coach.observe(obs,max(self.coach.clock,obs.t+obs.latency))
                if self.voice_transport=='rtc' and same_visual_context:self.rtc_observation.record(self,obs)
                self.log('observations.jsonl',asdict(obs))
                for row in self.vision.audit:self.log('models.jsonl',row)
                self.vision.audit.clear()
                await self.publish()
            except asyncio.CancelledError:raise
            except Exception as exc:
                self.log('errors.jsonl',{'error':type(exc).__name__,'t':anchor})
                if live_guide_enabled() and self.voice_transport!='rtc':
                    previous=self.scene_health.snapshot()
                    self.scene_health.feed_observation(Observation(anchor),self.coach.phase.value)
                    self.visual_changed(previous)
                    await self.publish()
                else:
                    await self.send({'type':'notice','text':'视觉判断暂时不可用，正在等待新的画面。','code':type(exc).__name__})
    def record_rtc_playback(self, value):
        if (self.voice_transport != 'rtc' or value.get('state') not in ('start', 'end')
                or not isinstance(value.get('playback_id'), str)
                or not 0 < len(value['playback_id']) <= 120):
            return
        latency = {}
        pending = getattr(self, '_voice_latency_turn', None)
        if value['state'] == 'start':
            pcm = getattr(self, '_rtc_first_pcm', None)
            if pcm and pcm['epoch'] == self.epoch:
                elapsed = time.monotonic() - pcm['at']
                identifier = value.get('utterance_id')
                exact = isinstance(identifier, str) and identifier == pcm['utterance_id']
                if 0 <= elapsed <= 60 and (exact or not identifier or not pcm['utterance_id']):
                    latency.update(first_pcm_to_playback_receipt_ms=elapsed * 1000,
                                   pcm_association='utterance_id' if exact else 'sequential')
                    self._rtc_first_pcm = None
            if (value.get('utterance_kind') == 'voice' and pending
                    and pending['epoch'] == self.epoch and not pending['claimed']
                    and 0 <= time.monotonic() - pending['final_at'] <= 60):
                pending['claimed'] = True
                latency.update({'turn': pending['id'], 'association': 'sequential',
                           'asr_final_to_playback_receipt_ms':
                               (time.monotonic() - pending['final_at']) * 1000})
                playbacks = getattr(self, '_voice_latency_playbacks', {})
                if len(playbacks) >= 32:
                    playbacks.pop(next(iter(playbacks)))
                playbacks[value['playback_id']] = latency
                self._voice_latency_playbacks = playbacks
        else:
            latency = getattr(self, '_voice_latency_playbacks', {}).pop(value['playback_id'], {})
        self.log_voice_session(
            'playback_receipt', **latency, playback_id=value['playback_id'],
            stage=value['state'], utterance_kind=value.get('utterance_kind'),
            utterance_id=value.get('utterance_id'),
            key=value.get('key'), reason=value.get('reason'),
            position_ms=value.get('position_ms'), text=value.get('text'),
            playback_duration_ms=value.get('playback_duration_ms'))
    def record_bean_card(self, value):
        bean = value.get('bean_id')
        revision, count = value.get('revision'), value.get('selected_count')
        checked, visible, label = value.get('checked'), value.get('visible'), value.get('label')
        if (not self.active or not isinstance(bean, str) or bean not in BY_ID
                or type(revision) is not int or not 0 <= revision <= 1_000_000
                or type(count) is not int or not 0 <= count <= len(BEANS)
                or type(checked) is not bool or type(visible) is not bool
                or not isinstance(label, str) or len(label) > 160):
            return
        receipt = (bean, revision, count, checked, visible, label)
        if receipt == getattr(self, '_last_bean_card_receipt', None):
            return
        self._last_bean_card_receipt = receipt
        self.log('selection.jsonl', {'event': 'bean_card_rendered', 'at': time.time(),
                 'source': 'browser', 'bean_id': bean, 'revision': revision,
                 'selected_count': count, 'checked': checked, 'visible': visible, 'label': label,
                 'server_bean': self.selected_bean['id'] if self.selected_bean else None,
                 'server_revision': getattr(self, 'bean_selection_revision', 0)})

    async def receive(self,message):
        if self.preview_only:raise ValueError('preview has no camera or workflow input')
        if self.omni_voice and message.get('bytes') is not None:return
        if message.get('text'):
            selection = json.loads(message['text'])
            if selection.get('type') == 'bean_card_rendered':
                self.record_bean_card(selection)
                return
            if selection.get('type') == 'choose_bean':
                if self.choosing_bean:
                    await self.choose_bean(selection.get('bean_id'))
                elif (type(selection.get('expected_revision')) is int
                      and isinstance(selection.get('request_id'), str)
                      and 0 < len(selection['request_id']) <= 128):
                    await self.replace_bean(selection.get('bean_id'), epoch=self.epoch,
                        turn='page-change:' + selection['request_id'], source='page',
                        expected_revision=selection['expected_revision'])
                return
        if self.choosing_bean:
            if message.get('bytes') is not None:return
            if message.get('text'):
                value=json.loads(message['text']);kind=value.get('type')
                if (kind=='rtc_progress_receipt' and self.voice_transport=='rtc'
                      and isinstance(value.get('id'),str) and value['id'].startswith('opening:')
                      and value.get('stage') in ('queued','held','covered','submitted','playing','completed','interrupted','failed')):
                    self.rtc_progress_receipt(
                        value['id'], value['stage'], turn=value.get('turn'),
                        source=value.get('source'), attempt=value.get('attempt'),
                        reason=value.get('reason'), ai_status=value.get('ai_status'),
                        wait_to_submit_ms=value.get('wait_to_submit_ms'),
                        submit_to_play_ms=value.get('submit_to_play_ms'),
                        wait_to_play_ms=value.get('wait_to_play_ms'))
                elif kind=='rtc_playback':self.record_rtc_playback(value)
                elif kind=='ping':await self.send({'type':'pong'})
                elif kind=='stop':self.active=False
                elif kind=='clock':await self.publish()
            return
        if message.get('bytes') is not None:
            data=message['bytes']
            if len(data)>2*1024*1024+4096 or len(data)<5:raise ValueError('frame_size')
            size=struct.unpack('>I',data[:4])[0]
            if not 0<size<4096 or size+4>=len(data):raise ValueError('header_size')
            meta=json.loads(data[4:4+size]);jpeg=data[4+size:]
            object_size=int(meta.get('objects_bytes',0));object_jpeg=None
            if object_size:
                if not 100<object_size<len(jpeg)-100:raise ValueError('objects_frame_size')
                jpeg,object_jpeg=jpeg[:-object_size],jpeg[-object_size:]
                validate_jpeg(object_jpeg)
            if meta.get('epoch')!=self.epoch:return
            t=float(meta['t'])
            if not math.isfinite(t) or t<0 or t>86400:raise ValueError('frame_timestamp')
            validate_jpeg(jpeg)
            self.stats['bytes']+=len(jpeg)+len(object_jpeg or b'')
            await self.send({'type':'frame.ack','session':self.id,'frame_id':str(meta.get('frame_id','')),'t':t})
            roi=valid_box(meta.get('roi'))
            if meta.get('quality')=='overview':
                if t<=self.last_tick+3 and (self.overview is None or t>self.overview.t):
                    self.overview=Frame(t,jpeg,'overview',str(meta.get('frame_id','')));self.signal.set()
                    if live_guide_enabled() and self.voice_transport!='rtc':
                        previous=self.scene_health.snapshot()
                        self.scene_health.feed_overview(jpeg,t,self.coach.phase.value)
                        self.visual_changed(previous)
                        if self.scene_health.snapshot()['revision']!=previous['revision']:
                            await self.publish()
                return
            if meta.get('quality')=='detail':
                request=self.detail_request
                if not request or meta.get('request_id')!=request['id'] or time.monotonic()>request['deadline']:return
                if request['start']-.1<=t<=request['end']+.04 and len(self.details)<6:
                    if all(abs(f.t-t)>.02 for f in self.details):
                        self.details.append(Frame(t,jpeg,'detail',str(meta.get('frame_id','')),roi));self.stats['details']+=1
            else:
                if t<=self.last_preview or t>self.last_tick+3:return
                self.last_preview=t;self.stats['previews']+=1
                self.frames.append(Frame(t,jpeg,'preview',str(meta.get('frame_id','')),roi,object_jpeg));self.signal.set()
        elif message.get('text'):
            value=json.loads(message['text']);kind=value.get('type')
            if kind=='clock':
                t=float(value['t'])
                if not math.isfinite(t) or t<self.last_tick or t>86400:raise ValueError('clock')
                self.bean_selected_pending=False
                if t-self.last_tick>self.coach.recipe.observation_gap and self.last_tick>0:
                    self.log('transport.jsonl',{'reason':'source_clock_gap','from':self.last_tick,'to':t})
                    self.coach.history.clear()
                    if self.coach.pour_started is not None:self.coach.pour_interval_unknown=True
                self.last_tick=t
                if self.omni_stage:self.coach.clock=max(self.coach.clock,t)
                elif not self.resume_needs_confirmation:self.coach.start(0.);self.coach.tick(t)
                if live_guide_enabled() and self.voice_transport!='rtc':
                    previous=self.scene_health.snapshot()
                    self.scene_health.feed_clock(t,self.coach.phase.value)
                    self.visual_changed(previous)
                await self.publish()
            elif kind=='brew_timing':self.record_brew_timing(value)
            elif kind=='ping':await self.send({'type':'pong'})
            elif kind=='detail.done' and self.detail_request and value.get('request_id')==self.detail_request['id']:
                self.detail_event.set()
            elif kind=='manual':
                if self.omni_stage:return
                try:
                    self.coach.manual(str(value.get('action')),self.last_tick)
                    if str(value.get('action')) in ('resume_observation','prepared','first_done','second_done','finish'):self.resume_needs_confirmation=False
                except ValueError:
                    await self.send({'type':'notice','text':'当前阶段不能确认完成，请先确认注水已结束。'})
                await self.publish()
            elif kind=='roi.manual':
                box=valid_box(value.get('box'));self.manual_roi=box is not None
                if box:
                    self.region.ground(box,self.last_tick,'manual');self.region.box=box
                else:self.region=Region()
                await self.send({**self.region.message(self.last_tick),'manual':self.manual_roi,'object_box':box})
            elif (kind=='rtc_progress_receipt' and self.voice_transport=='rtc'
                  and value.get('stage') in ('queued','held','covered','submitted','playing','completed','interrupted','failed')):
                self.rtc_progress_receipt(
                    value.get('id'), value['stage'], turn=value.get('turn'),
                    source=value.get('source'), attempt=value.get('attempt'),
                    reason=value.get('reason'), ai_status=value.get('ai_status'),
                    wait_to_submit_ms=value.get('wait_to_submit_ms'),
                    submit_to_play_ms=value.get('submit_to_play_ms'),
                    wait_to_play_ms=value.get('wait_to_play_ms'))
            elif kind=='rtc_playback':
                self.record_rtc_playback(value)
            elif kind=='playback':
                if hasattr(self.coach,'playback'):self.coach.playback(value)
                if live_guide_enabled() and self.voice_transport!='rtc':self.visual_playback(value)
                self.log('playback.jsonl',{'received_t':self.last_tick,'t':value.get('source_time',self.last_tick),
                    'key':value.get('key'),'state':value.get('state'),'event_t':value.get('event_t'),
                    'audio_ready_t':value.get('audio_ready_t'),'cached':value.get('cached'),'speech_id':value.get('speech_id')})
            elif kind=='stop':
                if isinstance(value.get('brew_timing'),dict):self.record_brew_timing(value['brew_timing'])
                self.active=False
    async def close(self, reason='closed'):
        if not self.bean_dialogue_ended:
            self.bean_dialogue_ended=True
            self.log_bean_dialogue('session_ended',reason=reason,choosing_bean=self.choosing_bean,selected=self.selected_bean is not None)
        self.active=False
        await self.rtc_relay.close()
        if self.resume_task and self.resume_task is not asyncio.current_task():self.resume_task.cancel()
        for task in self.audio_tasks:task.cancel()
        if self.audio_tasks:await asyncio.gather(*self.audio_tasks,return_exceptions=True)
        self.frames.clear();self.details.clear()
        if self.vision is not None:await self.vision.close()
        if self.speech is not None:await self.speech.close()

async def retain_for_resume(live):
    """Bound memory lifetime; disconnected sessions never keep model work running."""
    try:
        await asyncio.sleep(RESUME_SECONDS)
        if live.ws is None:
            live.log('transport.jsonl',{'reason':'resume_window_expired','last_clock':live.last_tick})
            await live.close();sessions.discard(live.id);socket_lives.pop(live.id,None)
    except asyncio.CancelledError:pass

@app.websocket('/ws')
async def websocket(ws:WebSocket):
    origin=ws.headers.get('origin');user=auth.identify(ws.cookies.get(COOKIE))
    if not user or not same_origin(origin,str(ws.url).replace('wss:','https:',1).replace('ws:','http:',1)):
        await ws.close(code=1008);return
    await ws.accept();live=None;worker=None;close_reason='finished';retain=False
    try:
        start=await asyncio.wait_for(ws.receive_json(),10)
        if start.get('type')!='start':raise ValueError('start_required')
        if not hmac.compare_digest(str(start.get('csrf','')),user['csrf']):raise ValueError('csrf')
        if start.get('voice_transport','legacy')!='legacy':raise ValueError('RTC requires authenticated HTTP start')
        if start.get('source')=='guide-preview':raise ValueError('preview requires authenticated RTC HTTP start')
        resume=str(start.get('resume_session',''))
        if resume:
            candidate=socket_lives.get(resume)
            if candidate is None or candidate.username!=user['username'] or not candidate.active:
                await ws.send_json({'type':'error','text':'之前的进度已无法恢复，请核对当前步骤后重新开始。','code':'resume_unavailable'})
                await ws.close(code=4409);return
            if candidate.ws is not None:
                await ws.close(code=1013);return
            live=candidate
            if live.resume_task:live.resume_task.cancel();live.resume_task=None
            live.ws=ws;live.epoch+=1;live.frames.clear();live.details.clear();live.signal.clear()
            live.coach.history.clear();live.resume_needs_confirmation=True
            if live.coach.pour_started is not None:live.coach.pour_interval_unknown=True
            live.log('transport.jsonl',{'reason':'resumed','last_clock':live.last_tick,'gap_seconds':time.monotonic()-(live.detached_at or time.monotonic())})
        else:
            if len(sessions)>=2:await ws.send_json({'type':'error','text':'当前会话已满'});return
            bean=selected_bean(start.get('bean_id'))
            recipe=Recipe(pours=int(start.get('pours',2)),bloom_seconds=float(start.get('bloom',Recipe.bloom_seconds)))
            settings={'bean':bean,'source':str(start.get('source','unknown'))[:16],'save_recording':start.get('save_recording') is True}
            live=Live(ws,recipe,user['username'],settings);sessions.add(live.id);socket_lives[live.id]=live
        await live.send({'type':'ready','session':live.id,'epoch':live.epoch,'preview_fps':2,'preview_side':480,'resumed':bool(resume)})
        if resume:
            await live.publish()
            await live.send({'type':'notice','text':'连接已恢复，原有进度已保留。请确认断线期间是否进行了新操作。','code':'resume_confirm'})
        worker=asyncio.create_task(live.worker());auth_check=time.monotonic()
        while live.active:
            message=await asyncio.wait_for(ws.receive(),15)
            if message['type']=='websocket.disconnect':
                close_reason='peer_disconnect:'+str(message.get('code'));retain=True;break
            if time.monotonic()-auth_check>=5:
                if not auth.identify(ws.cookies.get(COOKIE)):
                    close_reason='authentication_expired';await ws.close(code=4401);break
                auth_check=time.monotonic()
            await live.receive(message)
    except WebSocketDisconnect as exc:close_reason='socket_disconnect:'+str(exc.code);retain=True
    except asyncio.TimeoutError:close_reason='receive_idle_timeout';retain=True
    except (ValueError,KeyError,TypeError,HTTPException) as exc:
        close_reason='invalid_message:'+type(exc).__name__+':'+str(exc)[:100]
        with contextlib.suppress(Exception):await ws.send_json({'type':'error','text':'会话数据无效，请重新开始。','code':type(exc).__name__})
    finally:
        if worker:
            worker.cancel()
            with contextlib.suppress(asyncio.CancelledError):await worker
        if live and live.ws is ws:
            live.log('transport.jsonl',{'reason':close_reason,'last_clock':live.last_tick,'stats':live.stats,'at':time.time()})
            if retain and live.active:
                live.ws=None;live.detached_at=time.monotonic();live.frames.clear();live.signal.clear()
                for task in live.audio_tasks:task.cancel()
                live.resume_task=asyncio.create_task(retain_for_resume(live))
            else:
                await live.close();sessions.discard(live.id);socket_lives.pop(live.id,None)
        with contextlib.suppress(Exception):await ws.close()

class HttpBridge:
    """Bounded HTTPS polling transport for networks that interrupt WebSockets."""
    def __init__(self,user,recipe,settings):
        self.user=user;self.pending=deque(maxlen=128);self.latest_state=None;self.changed=asyncio.Event()
        self.closed=False;self.last_seen=time.monotonic();self.sequence=0;self.input_lock=asyncio.Lock()
        self.live=Live(self,recipe,user,{**settings,'transport':'https_poll'})
        self.worker=None if self.live.preview_only or self.live.omni_voice else asyncio.create_task(self.live.worker())
        self.watchdog=asyncio.create_task(self.expire())
    async def send_json(self,message):
        if self.closed:return
        if message.get('type')=='state':self.latest_state=message
        else:self.pending.append(message)
        self.changed.set()
    async def expire(self):
        try:
            while not self.closed:
                await asyncio.sleep(5)
                if time.monotonic()-self.last_seen>(120 if self.live.voice_transport=='rtc' else 45):
                    await self.close('http_lease_expired');return
        except asyncio.CancelledError:pass
    async def close(self,reason):
        if self.closed:return
        self.closed=True;self.changed.set()
        if self.worker is not None:self.worker.cancel()
        if asyncio.current_task() is not self.watchdog:self.watchdog.cancel()
        if self.worker is not None:
            with contextlib.suppress(asyncio.CancelledError):await self.worker
        self.live.log('transport.jsonl',{'reason':reason,'last_clock':self.live.last_tick,'stats':self.live.stats,'at':time.time()})
        await self.live.close(reason);sessions.discard(self.live.id);http_lives.pop(self.live.id,None)

def owned_http(request,identifier):
    bridge=http_lives.get(identifier)
    if bridge is None or bridge.closed or bridge.user!=request.state.user['username']:raise HTTPException(404,'会话已结束')
    bridge.last_seen=time.monotonic();return bridge

@app.post('/api/live/start')
async def http_start(request:Request):
    data=await bounded_json(request,8192)
    if len(sessions)>=2:raise HTTPException(429,'当前会话已满')
    transport=rtc_voice.select_transport(data.get('voice_transport','legacy'))
    preview=data.get('source')=='guide-preview'
    experience=data.get('experience') is True
    stage_live=data.get('stage_live') is True
    if stage_live and (not experience or transport!='rtc' or data.get('source')!='camera'
                       or os.getenv('COFFEE_RTC_PROVIDER','').strip()!='omni'):
        raise HTTPException(400,'全屏冲煮需要麦麦实时语音和摄像头')
    if experience:
        if preview or transport!='rtc' or not rtc_voice.voice_bean_selection_available():
            raise HTTPException(400,'语音选豆需要实时语音服务')
        if data.get('bean_id') is not None:raise HTTPException(400,'语音体验请先由咖啡师帮助选豆')
    if preview and (transport!='rtc' or data.get('save_recording',False) is not False):
        raise HTTPException(400,'导览预览仅支持不录制的实时语音')
    if preview and os.getenv('COFFEE_RTC_PROVIDER','').strip()=='omni':
        raise HTTPException(503,'麦麦测试入口仅支持实时语音对话')
    try:
        bean=None if preview or experience else selected_bean(data.get('bean_id'))
        recipe=Recipe() if preview else Recipe(pours=int(data.get('pours',2)),bloom_seconds=float(data.get('bloom',Recipe.bloom_seconds)))
    except (ValueError,TypeError):raise HTTPException(400,'配方参数无效')
    if stage_live and (recipe.pours not in (2,3) or not 0 < recipe.bloom_seconds <= 120):
        raise HTTPException(400,'全屏冲煮需要两轮或三轮注水，并设置闷蒸时间')
    settings={'bean':bean,'source':str(data.get('source','unknown'))[:16],
              'save_recording':not stage_live and data.get('save_recording') is True,
              'voice_transport':transport,'preview_only':preview,'experience':experience,'stage_live':stage_live}
    bridge=HttpBridge(request.state.user['username'],recipe,settings);identifier=bridge.live.id
    http_lives[identifier]=bridge;sessions.add(identifier)
    result={'type':'ready','bean':bean,'session':identifier,'epoch':1,'preview_fps':2,'preview_side':480,'transport':'https_poll','voice_transport':bridge.live.voice_transport,'choosing_bean':bridge.live.choosing_bean}
    if bridge.live.omni_voice:
        result['rtc']={'sessionConfig':{'videoEnabled':bridge.live.omni_video},'mode':'omni'}
    elif bridge.live.voice_transport=='rtc':
        result['rtc']={'sessionConfig':rtc_voice.session_config(str(request.base_url),identifier,preview=preview,bean=bean,experience=experience)}
        if not preview:
            opening_text = bean_dialogue.OPENING if experience else bridge.live.bean_opening or rtc_voice.OPENING
            result['rtc']['opening'] = opening_text
            bridge.live.register_rtc_progress({
                'id': 'opening:' + identifier,
                'phase': 'choose_bean' if experience else 'acquire',
                'epoch': bridge.live.epoch,
                'instruction': opening_text,
                'auto_announce': True,
                'next_action': {'key': 'bean_opening' if experience else 'place_dripper'},
            })
        if preview:
            result['rtc']['mode']='preview'
            result['preview_fps']=result['preview_side']=0
    return result

@app.post('/api/live/{identifier}/push')
async def http_push(identifier:str,request:Request):
    candidate=http_lives.get(identifier)
    if candidate is not None and candidate.live.preview_only:
        owned_voice(request,identifier)
        raise HTTPException(403,'导览预览不接收画面或操作')
    bridge=owned_http(request,identifier);data=await bounded_json(request,4*1024*1024)
    async with bridge.input_lock:
        try:
            seq=int(data['sequence']);messages=data['messages']
            if not isinstance(messages,list) or not 0<len(messages)<=24:raise ValueError('message_count')
            if seq<=bridge.sequence:return {'ok':True,'sequence':bridge.sequence}
            prepared=[]
            for item in messages:
                if item['kind']=='frame':
                    raw=base64.b64decode(item['value'],validate=True)
                    if not 5<=len(raw)<=2*1024*1024+4096:raise ValueError('frame_size')
                    prepared.append({'bytes':raw})
                elif item['kind']=='text':prepared.append({'text':json.dumps(item['value'])})
                else:raise ValueError('message_kind')
            for message in prepared:await bridge.live.receive(message)
            bridge.sequence=seq
        except (ValueError,KeyError,TypeError,binascii.Error) as exc:
            raise HTTPException(400,'实时数据格式无效：'+type(exc).__name__)
    if not bridge.live.active:await bridge.close('client_stop')
    return {'ok':True,'sequence':seq}

@app.get('/api/live/{identifier}/poll')
async def http_poll(identifier:str,request:Request):
    bridge=owned_http(request,identifier)
    try:await asyncio.wait_for(bridge.changed.wait(),8)
    except asyncio.TimeoutError:pass
    bridge.changed.clear()
    # Latest state precedes queued audio so obsolete speech is checked against it.
    selected=([{'type':'bean_selected','bean':bridge.live.selected_bean,
                'source':bridge.live.bean_selected_source,'opening':bridge.live.bean_opening}]
              if bridge.live.bean_selected_pending else [])
    messages=selected+([bridge.latest_state] if bridge.latest_state else [])+list(bridge.pending)
    bridge.latest_state=None;bridge.pending.clear()
    return {'messages':messages,'closed':bridge.closed}

@app.delete('/api/live/{identifier}')
async def http_stop(identifier:str,request:Request):
    bridge=owned_http(request,identifier)
    body=bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body)>1024:raise HTTPException(413,'请求过大')
    if body:
        try:
            value=json.loads(body)
            if not isinstance(value,dict) or set(value)!={'brew_timing'} or not isinstance(value['brew_timing'],dict):
                raise ValueError()
        except (ValueError,UnicodeError):
            raise HTTPException(400,'结束请求格式无效')
        bridge.live.record_brew_timing(value['brew_timing'])
    await bridge.close('client_stop')
    return {'ok':True}
