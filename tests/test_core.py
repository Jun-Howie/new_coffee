"""Small offline regressions for brewing, authentication, transport and recording."""
import asyncio
import hashlib
import json
from pathlib import Path
import secrets
import subprocess
import uuid

import pytest
from fastapi.testclient import TestClient
from coffee_helper.domain import Coach, Observation, Phase, Recipe
from coffee_helper.workflow import RinseWaterGuide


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
    pour(coach,36,40); assert coach.phase==Phase.NEXT
    pour(coach,44,48); coach.tick(78)
    assert coach.pour_count==3 and coach.phase==Phase.DRAIN and coach.timed_completion
    coach.manual('finish',79); assert coach.phase==Phase.DONE


def test_authoritative_recipe_and_runtime_budget_are_in_snapshot():
    recipe=Recipe()
    assert (recipe.pours,recipe.dose_grams,recipe.water_temperature_c,
            recipe.total_water_grams,recipe.pour_water_grams)==(3,15,90,240,(50,120,70))
    assert (recipe.bloom_seconds,recipe.total_duration_seconds)==(20,150)
    assert (recipe.grind,recipe.water_flow,recipe.dripper,recipe.filter_paper)==(
        '细研磨','大水流','V60陶瓷滤杯','Mola低速滤纸')
    assert recipe.wait_between_pours is False

    coach=Coach(recipe)
    snapshot=coach.snapshot()
    assert snapshot['recipe']['pour_water_grams']==[50,120,70]
    assert snapshot['recipe']['pour_targets_grams']==[50,170,240]
    assert snapshot['max_brew_seconds']==150
    assert snapshot['brew_started_at'] is snapshot['brew_remaining_seconds'] is None

    coach.phase=Phase.FIRST;coach.powder_added=True
    coach.observe(observation(10,flow='yes'));coach.observe(observation(11,flow='yes'))
    snapshot=coach.snapshot()
    assert snapshot['brew_started_at']==10
    assert snapshot['brew_remaining_seconds']==149
    coach.tick(161)
    assert coach.snapshot()['brew_remaining_seconds']==0
    assert coach.phase is not Phase.DONE


def test_rinse_advice_budget_and_movement():
    guide=RinseWaterGuide(); guide.wet(0)
    assert guide.can_remind(0); guide.record_reminder(0)
    assert not guide.can_remind(24); assert guide.can_remind(25)
    guide.record_reminder(25); guide.wet(40)
    assert not guide.can_remind(100) and not guide.snapshot()['blocking']
    assert guide.moved(41) and not guide.can_remind(1000)


def test_flow_conflict_and_short_pause():
    coach=Coach(); coach.manual('prepared',0)
    for t,flow in [(1,'yes'),(1.5,'yes'),(2,'no'),(2.5,'no'),(3,'yes')]:
        coach.observe(observation(t,flow=flow))
    assert coach.pour_count==1 and coach.phase==Phase.POURING


@pytest.fixture
def app_env(tmp_path, monkeypatch):
    from coffee_helper import config
    monkeypatch.setattr(config,'ROOT',tmp_path)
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
        ws.send_json({'type':'start','csrf':reply.json()['csrf'],'bean_id':'ethiopia_bensa_washed_74158','pours':3})
        assert ws.receive_json()['type']=='ready'
        ws.send_json({'type':'stop'})
    result=client.post('/api/live/start',json={'pours':3,'bean_id':'ethiopia_bensa_washed_74158'}).json(); identifier=result['session']
    assert client.delete('/api/live/'+identifier).status_code==200
    assert identifier not in server.http_lives


def test_fullscreen_stage_ignores_client_recipe_and_uses_authoritative_recipe(app_env):
    client, login, server, _ = app_env
    login()
    response = client.post('/api/live/start', json={
        'stage_live': True, 'source': 'camera', 'experience': True, 'voice_transport': 'rtc',
        'pours': 2, 'bloom': 30,
    })
    assert response.status_code == 200
    identifier = response.json()['session']
    assert server.http_lives[identifier].live.coach.recipe == Recipe()
    assert client.delete('/api/live/'+identifier).status_code == 200


def test_omni_session_ignores_raw_camera_packets(app_env):
    _,_,server,_=app_env
    class Socket:
        def __init__(self): self.messages=[]
        async def send_json(self,value): self.messages.append(value)
    async def run():
        live=server.Live(Socket(),Recipe(),'alice')
        try:
            await live.receive({'bytes':b'not-a-local-vision-frame'})
            assert list(live.frames)==[] and live.stats['previews']==0
            assert live.omni_stage and live.omni_voice and live.voice_transport=='rtc'
        finally: await live.close()
    asyncio.run(run())


def test_upload_resume_checksum_and_owner_isolation(app_env):
    client,login,_,root=app_env; login(); media=root/'sample.webm'
    subprocess.run(['ffmpeg','-v','error','-f','lavfi','-i','color=size=64x64:rate=5',
                    '-f','lavfi','-i','anullsrc=r=48000:cl=mono','-t','0.3','-c:v','libvpx',
                    '-c:a','libopus','-y',str(media)],check=True)
    raw=media.read_bytes(); sid=uuid.uuid4().hex; session=root/'var/sessions'/sid;session.mkdir(parents=True)
    (session/'session.json').write_text(json.dumps({'username':'alice'}))
    (session/'omni-visual.jsonl').write_text('{"phase":"first_pour"}\n')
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
    archive=Path(result.json()['saved_location'])
    assert (archive/'server-omni-visual.jsonl').read_text()=='{"phase":"first_pour"}\n'
    assert client.get(result.json()['download_url']).content==raw
    login('bob'); assert client.get(url).status_code==404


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


def test_native_projection_reports_preparation_and_counts_pours_only_after_stop():
    from types import SimpleNamespace
    from coffee_helper.server import Live

    coach = Coach(Recipe(pours=3))
    snapshots = []

    async def publish():
        snapshots.append(coach.snapshot())

    live = SimpleNamespace(active=True, omni_stage=True, choosing_bean=False, coach=coach, last_tick=10,
                           first_pour_source_t=None, omni_visual=None, publish=publish, log=lambda *_: None)
    evidence = dict.fromkeys(('dripper', 'paper', 'rinse', 'rinse_discarded', 'grounds'), 'observed')

    async def run():
        await Live.apply_omni_visual_state(live, {
            'node': 'start_pour_1', 'status': 'running', 'phase': 'first_pour',
            'pours': 0, 'observed_steps': evidence,
        })
        for round_number, next_phase in enumerate(('wait', 'intermediate_wait', 'drawdown'), start=1):
            await Live.apply_omni_visual_state(live, {
                'node': f'pour_{round_number}', 'status': 'running', 'phase': 'pouring',
                'pours': round_number - 1, 'round': round_number,
            })
            await Live.apply_omni_visual_state(live, {
                'node': f'pour_{round_number}', 'status': 'completed', 'phase': next_phase,
                'pours': round_number, 'round': round_number,
            })

    asyncio.run(run())
    assert coach.observed_steps == evidence
    assert coach.rinsed and coach.quality_confirmed and coach.disposal_confirmed
    assert [(s['pours'], s['completed_pours'], s['active_pour']) for s in snapshots] == [
        (0, 0, None), (1, 0, 1), (1, 1, None), (2, 1, 2), (2, 2, None), (3, 2, 3), (3, 3, None),
    ]
    assert [s['phase'] for s in snapshots] == [
        'first_pour','pouring','wait','pouring','next_pour','pouring','drawdown',
    ]


def test_manual_grounds_confirmation_reanchors_the_native_workflow():
    from types import SimpleNamespace
    from coffee_helper.server import Live

    async def publish():
        pass

    coach = Coach()
    coach.phase = Phase.GROUNDS
    coach.clock = coach.last_visible = 10
    live = SimpleNamespace(preview_only=False, omni_voice=True, omni_stage=True, choosing_bean=False,
                           coach=coach, last_tick=10, omni_preparation_override=None,
                           omni_visual={'proof': {'facts': {'grounds_present': 'unknown'}}}, publish=publish)

    asyncio.run(Live.receive(live, {'text': json.dumps({'type': 'manual', 'action': 'grounds_added'})}))

    assert coach.phase is Phase.FIRST
    assert coach.observed_steps['grounds'] == 'user_reported'
    assert live.omni_preparation_override == Phase.FIRST.value
    assert live.omni_visual is None
