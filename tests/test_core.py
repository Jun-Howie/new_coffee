"""Small offline regressions for brewing, authentication, transport and recording."""
import asyncio
import hashlib
import io
import json
from pathlib import Path
import secrets
import struct
import subprocess
import uuid
import wave

import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from coffee_helper.domain import Coach, Observation, Phase, Recipe
from coffee_helper.workflow import RinseWaterGuide
from coffee_helper.vision import fuse_flow


def test_narrow_grounds_report_preserves_preparation_and_history():
    coach = Coach()
    coach.phase = Phase.GROUNDS
    coach.clock = 12
    coach.phase_since = 8
    coach.history = [Observation(10, flow='no')]
    coach.pending_actions.update(('paper_checked', 'next_ready'))
    coach.last_flow = 4
    coach.pour_end = 5
    facts = coach.facts.snapshot()
    history = list(coach.history)
    assert coach.report_grounds(8, 'turn')
    assert coach.phase == Phase.FIRST and coach.phase_since == 12
    assert coach.powder_added and coach.observed_steps['grounds'] == 'user_reported'
    assert coach.pending_actions == {'paper_checked', 'next_ready'}
    assert coach.history == history and coach.facts.snapshot() == facts
    assert (coach.last_flow, coach.pour_end, coach.pour_count) == (4, 5, 0)
    assert coach.deadline is None and coach.pour_started is None
    assert [e.kind for e in coach.events] == ['user_report', 'phase']
    assert coach.events[0].evidence_t is None
    assert coach.events[0].payload['source'] == 'voice'
    before = repr(vars(coach))
    assert not coach.report_grounds(8, 'turn')
    assert repr(vars(coach)) == before
    assert not coach.reminder_valid({'key': 'grounds_wait'})


@pytest.mark.parametrize('field,value', [('phase', Phase.PAPER), ('pour_count', 1),
    ('pour_started', 0), ('deadline', 0), ('drain_deadline', 0), ('saved_drain_deadline', 0),
    ('resume_pending', True), ('transport_stale', True), ('rinse_active', True),
    ('pour_interval_unknown', True),
    ('phase_since', 1)])
def test_narrow_grounds_report_rejects_without_mutation(field, value):
    coach = Coach()
    coach.phase = Phase.GROUNDS
    setattr(coach, field, value)
    before = repr(vars(coach))
    assert not coach.report_grounds(0, 'turn')
    assert repr(vars(coach)) == before


@pytest.mark.parametrize('scene_result', ['not_run', 'present', 'failed'])
def test_vision_observation_keeps_crop_and_scene_provenance(monkeypatch, scene_result):
    from coffee_helper.vision import Frame, QUESTIONS, Vision

    async def run():
        vision = Vision()
        await vision.http.aclose()
        facts = {'visible': 'clear', 'carafe': 'absent', 'dripper': 'present',
                 'paper': 'absent', 'grounds': 'absent'}

        def handler(request):
            assert str(request.url) == vision.knowline
            return httpx.Response(200, json={'answers': {
                key: {'probabilities': {facts.get(key, 'unknown'): 1.}} for key in QUESTIONS}})

        vision.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))

        async def action(frames):
            return {}, 0.

        async def scene(frames):
            if scene_result == 'failed': raise httpx.ReadTimeout('offline scene failure')
            return {'carafe': 'present', 'assembly': 'on'}, 0.

        monkeypatch.setattr(vision, 'action', action)
        monkeypatch.setattr(vision, 'scene', scene)
        source_roi = [.2, .15, .4, .6]
        frame = Frame(6.14, b'crop', roi=source_roi,
                      overview_jpeg=b'wide' if scene_result != 'not_run' else None,
                      overview_t=5.051 if scene_result != 'not_run' else None)
        try:
            obs, _ = await vision.decide([frame], phase='acquire')
            assert obs.roi == source_roi and obs.roi is not source_roi
            if scene_result == 'not_run':
                assert 'scene_evidence_t' not in obs.timings
            else:
                assert obs.timings['scene_evidence_t'] == 5.051
            assert obs.carafe_visible == ('yes' if scene_result == 'present' else 'unknown')
            assert obs.objects['carafe'] == ('present' if scene_result == 'present' else 'absent')
            if scene_result == 'failed':
                assert 'scene:ReadTimeout' in vision.audit[-1]['errors']
        finally:
            await vision.close()

    asyncio.run(run())


def observation(t, **changes):
    values=dict(visible='clear',apparatus='grounds',bed='wet',flow='no',finish='on')
    return Observation(t, **(values | changes))


@pytest.mark.parametrize('phase', [Phase.ACQUIRE, Phase.DRIPPER])
def test_bare_dripper_setup_accepts_normal_inference_cadence(phase):
    coach = Coach()
    coach.phase = phase
    for t in (20.0395, 22.814):
        coach.observe(observation(t, apparatus='bare_dripper'))
        assert coach.phase == phase
    coach.observe(observation(25.5872, apparatus='bare_dripper'))
    assert coach.phase == Phase.PAPER


@pytest.mark.parametrize('phase', [Phase.ACQUIRE, Phase.DRIPPER])
@pytest.mark.parametrize('middle,last', [
    (observation(22.814, apparatus='unknown'), 25.5872),
    (observation(22.814, apparatus='bare_dripper', visible='occluded'), 25.5872),
    (observation(22.814, apparatus='bare_dripper'), 31.),
])
def test_bare_dripper_setup_requires_three_continuous_clear_observations(phase, middle, last):
    coach = Coach()
    coach.phase = phase
    coach.observe(observation(20.0395, apparatus='bare_dripper'))
    coach.observe(middle)
    coach.observe(observation(last, apparatus='bare_dripper'))
    assert coach.phase == phase


def pour(coach, start, end):
    for t in [start,start+1]: coach.observe(observation(t,flow='yes'))
    for t in [end,end+1,end+2]: coach.observe(observation(t))


def test_three_pours_timers_and_explicit_finish():
    coach=Coach(Recipe(pours=3,bloom_seconds=30)); coach.manual('prepared',0); coach.manual('paper_checked',0)
    pour(coach,1,5)
    assert coach.phase==Phase.WAIT and coach.deadline==35
    coach.observe(observation(10,visible='occluded',flow='unknown'))
    coach.tick(35); assert coach.phase==Phase.NEXT
    pour(coach,36,40); assert coach.phase==Phase.BETWEEN
    coach.manual('next_ready',43); pour(coach,44,48); coach.tick(78)
    assert coach.pour_count==3 and coach.phase==Phase.DRAIN and coach.timed_completion
    coach.manual('finish',79); assert coach.phase==Phase.DONE


def test_rinse_advice_budget_and_movement():
    guide=RinseWaterGuide(); guide.wet(0)
    assert guide.can_remind(0); guide.record_reminder(0)
    assert not guide.can_remind(24); assert guide.can_remind(25)
    guide.record_reminder(25); guide.wet(40)
    assert not guide.can_remind(100) and not guide.snapshot()['blocking']
    assert guide.moved(41) and not guide.can_remind(1000)


def test_flow_conflict_and_short_pause():
    assert fuse_flow('yes',{'no':.9})=='unknown'
    assert fuse_flow('yes',{})=='yes'
    coach=Coach(); coach.manual('prepared',0)
    for t,flow in [(1,'yes'),(1.5,'yes'),(2,'no'),(2.5,'no'),(3,'yes')]:
        coach.observe(observation(t,flow=flow))
    assert coach.pour_count==1 and coach.phase==Phase.POURING


@pytest.fixture
def app_env(tmp_path, monkeypatch):
    from coffee_helper import config,speech
    monkeypatch.setattr(config,'ROOT',tmp_path); monkeypatch.setattr(speech,'ROOT',tmp_path)
    from coffee_helper import server
    from coffee_helper.auth import AuthStore
    from coffee_helper.recordings import RecordingStore
    store=AuthStore(tmp_path); password=secrets.token_urlsafe(24)
    store.add_user('alice',password); store.add_user('bob',password)
    monkeypatch.setattr(server,'ROOT',tmp_path); monkeypatch.setattr(server,'auth',store)
    monkeypatch.setattr(server,'recordings',RecordingStore(tmp_path))
    with TestClient(server.app,base_url='https://testserver',headers={'Origin':'https://testserver'}) as client:
        def login(name='alice'):
            reply=client.post('/api/auth/login',json={'username':name,'password':password})
            assert reply.status_code==200
            client.headers['X-CSRF-Token']=reply.json()['csrf']
            return reply
        yield client,login,server,tmp_path


def test_login_csrf_logout_and_version(app_env):
    client,login,_,_=app_env
    assert client.get('/static/app.js').status_code==401
    reply=login(); assert 'httponly' in reply.headers['set-cookie'].lower()
    assert client.get('/api/health').json()['version']=='2.1.4-demo.1'
    assert client.post('/api/auth/logout',json={},headers={'X-CSRF-Token':'invalid'}).status_code==403
    assert client.post('/api/auth/logout',json={}).status_code==200
    assert client.get('/api/auth/me').status_code==401


def test_stage_display_requires_login_and_keeps_the_live_entry(app_env):
    client,login,_,_=app_env
    response=client.get('/stage',follow_redirects=False)
    assert response.status_code==303
    assert response.headers['location']=='/login?view=stage'
    assert client.get('/static/stage.js').status_code==401
    login()
    response=client.get('/stage')
    assert response.status_code==200
    assert '/static/stage-live-boot.js' in response.text
    assert '/static/app.js' in response.text
    demo=client.get('/stage?demo=1')
    assert demo.status_code==200 and '/static/stage.js' in demo.text
    assert '<button' not in demo.text
    assert '/static/app.js' in client.get('/').text
    assert "script-src 'self'" in response.headers['content-security-policy']


def test_websocket_and_http_session_lifecycle(app_env):
    client,login,server,_=app_env; reply=login()
    with client.websocket_connect('wss://testserver/ws',headers={'Origin':'https://testserver','Cookie':'coffee_session='+client.cookies.get('coffee_session')}) as ws:
        ws.send_json({'type':'start','csrf':reply.json()['csrf'],'bean_id':'ethiopia_74110','pours':3})
        assert ws.receive_json()['type']=='ready'
        ws.send_json({'type':'stop'})
    result=client.post('/api/live/start',json={'pours':3,'bean_id':'ethiopia_74110'}).json(); identifier=result['session']
    assert client.delete('/api/live/'+identifier).status_code==200
    assert identifier not in server.http_lives


def test_two_view_frame_acknowledgement(app_env):
    _,_,server,_=app_env
    class Socket:
        def __init__(self): self.messages=[]
        async def send_json(self,value): self.messages.append(value)
    output=io.BytesIO(); Image.new('RGB',(80,100),'white').save(output,'JPEG'); jpeg=output.getvalue()
    async def run():
        socket=Socket(); live=server.Live(socket,Recipe(),'alice')
        try:
            header=json.dumps({'epoch':1,'t':1,'quality':'preview','frame_id':'p:1','roi':[.2,.2,.4,.5],'objects_bytes':len(jpeg)}).encode()
            await live.receive({'bytes':struct.pack('>I',len(header))+header+jpeg+jpeg})
            assert socket.messages[-1]['type']=='frame.ack'
            assert live.frames[-1].jpeg==live.frames[-1].objects_jpeg==jpeg
        finally: await live.close()
    asyncio.run(run())


def test_voice_active_skips_new_visual_inference_without_stopping_worker(app_env):
    _,_,server,_=app_env
    class Socket:
        async def send_json(self,value): pass
    output=io.BytesIO(); Image.new('RGB',(80,100),'white').save(output,'JPEG'); jpeg=output.getvalue()
    async def run():
        live=server.Live(Socket(),Recipe(),'alice')
        calls=[]
        async def decide(frames,phase=None):
            calls.append((frames,phase))
            return Observation(frames[-1].t),False
        live.vision.decide=decide
        async def unexpected_locate(frame):
            raise AssertionError('voice priority must also pause ROI localization')
        live.vision.locate=unexpected_locate
        live.region.update=lambda *args: None
        live.frames.append(server.Frame(1,jpeg,'preview','p:1',[.2,.2,.4,.5]))
        live.overview=live.frames[-1]
        live.voice_active=True;live.signal.set()
        worker=asyncio.create_task(live.worker())
        try:
            await asyncio.sleep(.05)
            assert calls==[]
            assert not worker.done()
        finally:
            worker.cancel()
            with pytest.raises(asyncio.CancelledError): await worker
            await live.close()
    asyncio.run(run())


def test_voice_active_discards_inflight_visual_result(app_env):
    _,_,server,_=app_env
    class Socket:
        async def send_json(self,value): pass
    output=io.BytesIO(); Image.new('RGB',(80,100),'white').save(output,'JPEG'); jpeg=output.getvalue()
    async def run():
        live=server.Live(Socket(),Recipe(),'alice')
        started=asyncio.Event(); release=asyncio.Event(); calls=[]
        async def decide(frames,phase=None):
            calls.append((frames,phase))
            started.set()
            await release.wait()
            return Observation(frames[-1].t,visible='clear',flow='yes'),False
        live.vision.decide=decide
        live.frames.append(server.Frame(1,jpeg,'preview','p:1',[.2,.2,.4,.5]))
        live.signal.set()
        worker=asyncio.create_task(live.worker())
        try:
            await asyncio.wait_for(started.wait(),1)
            live.voice_active=True
            release.set()
            await asyncio.sleep(.05)
            assert len(calls)==1
            assert live.coach.history==[]
            assert not worker.done()
        finally:
            worker.cancel()
            with pytest.raises(asyncio.CancelledError): await worker
            await live.close()
    asyncio.run(run())


def test_upload_resume_checksum_and_owner_isolation(app_env):
    client,login,_,root=app_env; login(); media=root/'sample.webm'
    subprocess.run(['ffmpeg','-v','error','-f','lavfi','-i','color=size=64x64:rate=5',
                    '-f','lavfi','-i','anullsrc=r=48000:cl=mono','-t','0.3','-c:v','libvpx',
                    '-c:a','libopus','-y',str(media)],check=True)
    raw=media.read_bytes(); sid=uuid.uuid4().hex; session=root/'var/sessions'/sid;session.mkdir(parents=True)
    (session/'session.json').write_text(json.dumps({'username':'alice'}))
    data={'record_id':str(uuid.uuid4()),'total_bytes':len(raw),'started_at':'2026-01-01T00:00:00Z',
          'mime_type':'video/webm','server_session':sid,'manifest':{}}
    identifier=client.post('/api/recordings',json=data).json()['record_id']; url='/api/recordings/'+identifier
    def send(blob,offset):
        return client.put(url+'/chunks',content=blob,headers={'X-Upload-Offset':str(offset),'X-Chunk-SHA256':hashlib.sha256(blob).hexdigest()})
    half=len(raw)//2
    assert send(raw[:half],0).json()['offset']==half
    assert send(raw[:half],0).json()['offset']==half
    assert client.post(url+'/complete',json={}).status_code==409
    assert send(raw[half:],half).json()['offset']==len(raw)
    result=client.post(url+'/complete',json={}); assert result.status_code==200
    assert result.json()['sha256']==hashlib.sha256(raw).hexdigest()
    assert client.get(result.json()['download_url']).content==raw
    login('bob'); assert client.get(url).status_code==404


def test_tts_adapter_returns_wav(tmp_path):
    import importlib.util
    import sys
    source=Path(__file__).resolve().parents[1]/'services/tts_server.py'
    spec=importlib.util.spec_from_file_location('coffee_tts',source); module=importlib.util.module_from_spec(spec)
    sys.modules[spec.name]=module; spec.loader.exec_module(module)
    class Engine:
        def infer(self,**kwargs):
            assert kwargs['lang']=='ZH'
            with wave.open(kwargs['output_path'],'wb') as wav:
                wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(22050); wav.writeframes(b'\0\0'*2205)
    with TestClient(module.create_app(Engine(),tmp_path/'voice.wav')) as client:
        reply=client.post('/v1/audio/speech',json={'input':'一起冲杯咖啡吧。'})
        assert reply.status_code==200 and reply.content[:4]==b'RIFF'
        assert client.post('/v1/audio/speech',json={'input':'你好','voice':'missing'}).status_code==400


def test_native_projection_countdown_does_not_refresh_an_old_camera_frame():
    import asyncio
    from types import SimpleNamespace
    from coffee_helper.domain import Coach
    from coffee_helper.server import Live

    async def publish():
        pass

    live = SimpleNamespace(active=True, omni_stage=True, choosing_bean=False, coach=Coach(),
                           last_tick=10, omni_visual=None, stats={'inferences': 0},
                           publish=publish, log=lambda *_: None)
    proof = {'source_t': 9.5, 'facts': {'pouring': 'no'}}
    state = {'phase': 'wait', 'pours': 1, 'node': 'bloom', 'status': 'running',
             'observation': proof, 'remaining': 20}
    asyncio.run(Live.apply_omni_visual_state(live, state))
    receipt = live.omni_visual
    asyncio.run(Live.apply_omni_visual_state(live, {**state, 'remaining': 19}))
    assert live.omni_visual is receipt
    assert live.stats['inferences'] == 1
