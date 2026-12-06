import asyncio
from types import SimpleNamespace

from coffee_helper import server
from coffee_helper.domain import Event, Recipe
from test_voice import env


class Health:
    def __init__(self):
        self.value = {'status': 'ok', 'reason': None, 'revision': 1}

    def snapshot(self):
        return dict(self.value)


def test_visual_episode_deferred_during_user_turn_and_repeats_after_recovery(monkeypatch, tmp_path):
    monkeypatch.setenv('COFFEE_LIVE_GUIDE', '1')
    monkeypatch.setattr(server, 'ROOT', tmp_path)

    async def run():
        messages = []
        calls = []
        live = server.Live(SimpleNamespace(), Recipe(), 'test')
        live.scene_health = Health()

        async def send(value):
            messages.append(value)

        async def answer(current, question, **kwargs):
            kwargs['check']()
            calls.append(current.scene_health.snapshot()['revision'])
            return '请将镜头对准滤杯。', server.dialogue_signature(current)

        async def synthesize(value):
            return {'url': '/audio/test.wav', 'text': value}

        live.send = send
        live.speech.synthesize = synthesize
        monkeypatch.setattr(server, 'guide_respond', answer)
        try:
            old = live.scene_health.snapshot()
            live.scene_health.value = {'status': 'lost', 'reason': 'apparatus_missing', 'revision': 2}
            live.voice_active = True
            live.visual_changed(old)
            await live.publish()
            assert calls == []
            assert live.pending_guidance
            live.voice_active = False
            live.start_guidance()
            await asyncio.gather(*tuple(live.audio_tasks))
            assert calls == [2]
            await live.publish()
            await asyncio.gather(*tuple(live.audio_tasks))
            assert calls == [2]
            delivered = live.visual_delivery['id']
            assert ('visual', 1) not in live.proactive_phases
            live.visual_playback({'visual_alert_id':delivered,'state':'started'})
            live.visual_playback({'visual_alert_id':delivered,'state':'ended'})
            old = live.scene_health.snapshot()
            live.scene_health.value = {'status': 'lost', 'reason': 'view_occluded', 'revision': 3}
            live.visual_changed(old)
            await live.publish()
            await asyncio.gather(*tuple(live.audio_tasks))
            assert calls == [2], 'persistent loss is one alert episode even if its reason changes'

            old = live.scene_health.snapshot()
            live.scene_health.value = {'status': 'ok', 'reason': None, 'revision': 4}
            live.visual_changed(old)
            assert live.pending_guidance is None
            old = live.scene_health.snapshot()
            live.scene_health.value = {'status': 'lost', 'reason': 'view_occluded', 'revision': 5}
            live.visual_changed(old)
            await live.publish()
            await asyncio.gather(*tuple(live.audio_tasks))
            assert calls == [2, 5]
            spoken = [row for row in messages if row['type'] == 'speech']
            assert [row['event']['payload']['visual_revision'] for row in spoken] == [2, 5]
        finally:
            await live.close()

    asyncio.run(run())


def test_recovered_scene_cancels_generated_alert_before_tts(monkeypatch, tmp_path):
    monkeypatch.setenv('COFFEE_LIVE_GUIDE', '1')
    monkeypatch.setattr(server, 'ROOT', tmp_path)

    async def run():
        live = server.Live(SimpleNamespace(), Recipe(), 'test')
        live.scene_health = Health()
        entered = asyncio.Event()
        sent = []
        tts = []

        async def send(value):
            sent.append(value)

        async def answer(current, question, **kwargs):
            entered.set()
            await asyncio.Event().wait()

        async def synthesize(value):
            tts.append(value)

        monkeypatch.setattr(server, 'guide_respond', answer)
        live.send = send
        live.speech.synthesize = synthesize
        old = live.scene_health.snapshot()
        live.scene_health.value = {'status': 'lost', 'reason': 'camera_moved', 'revision': 2}
        live.visual_changed(old)
        await live.publish()
        await entered.wait()
        old = live.scene_health.snapshot()
        live.scene_health.value = {'status': 'ok', 'reason': None, 'revision': 3}
        live.visual_changed(old)
        await asyncio.gather(*tuple(live.audio_tasks), return_exceptions=True)
        assert tts == []
        assert not any(row['type'] == 'speech' for row in sent)
        await live.close()

    asyncio.run(run())


def test_cancel_before_guidance_coroutine_starts_does_not_stick(monkeypatch, tmp_path):
    monkeypatch.setenv('COFFEE_LIVE_GUIDE', '1')
    monkeypatch.setattr(server, 'ROOT', tmp_path)

    async def run():
        live = server.Live(SimpleNamespace(), Recipe(), 'test')
        live.scene_health = Health()
        called = []

        async def send(value):
            pass

        async def answer(current, question, **kwargs):
            called.append(question)
            return '', server.dialogue_signature(current)

        live.send = send
        monkeypatch.setattr(server, 'guide_respond', answer)
        event = Event(0, 'speech', 'start', 'acquire', '准备好器具')
        live.pending_guidance = (('acquire', 0), event)
        live.start_guidance()
        cancelled = live.proactive_task
        cancelled.cancel()
        await asyncio.gather(cancelled, return_exceptions=True)
        await asyncio.sleep(0)
        assert not live.guidance_busy or live.proactive_task is not cancelled
        for _ in range(4):
            await asyncio.sleep(0)
        assert called == ['准备好器具']
        await live.close()

    asyncio.run(run())


def test_alert_transient_generation_failure_retries_without_marking_delivered(monkeypatch, tmp_path):
    monkeypatch.setenv('COFFEE_LIVE_GUIDE', '1')
    monkeypatch.setattr(server, 'ROOT', tmp_path)

    async def run():
        live = server.Live(SimpleNamespace(), Recipe(), 'test')
        live.scene_health = Health()
        live.scene_health.value = {'status':'lost','reason':'camera_moved','revision':2}
        live.visual_alert_episode = 1
        calls = []
        sent = []

        async def answer(current, question, **kwargs):
            calls.append(question)
            if len(calls) == 1:
                raise OSError('temporary upstream outage')
            return '请重新对准滤杯。', server.dialogue_signature(current)

        async def send(value):
            sent.append(value)

        async def synthesize(value):
            return {'url':'/audio/check.wav'}

        live.send = send
        live.speech.synthesize = synthesize
        monkeypatch.setattr(server, 'guide_respond', answer)
        key = ('visual',1)
        live.pending_guidance = (key,Event(0,'speech','visual_alert','acquire','画面异常'))
        live.start_guidance()
        await asyncio.gather(live.proactive_task)
        assert key not in live.proactive_phases
        assert live.pending_guidance
        await asyncio.sleep(1.02)
        for _ in range(5):
            await asyncio.sleep(0)
        assert len(calls) == 2
        assert key not in live.proactive_phases
        receipt = live.visual_delivery['id']
        live.visual_playback({'visual_alert_id':receipt,'state':'started'})
        live.visual_playback({'visual_alert_id':receipt,'state':'ended'})
        assert key in live.proactive_phases
        assert len([x for x in sent if x['type']=='speech']) == 1
        await live.close()

    asyncio.run(run())


def test_normal_coffee_answer_survives_unrelated_health_change(env, monkeypatch):
    from test_voice import enable
    from coffee_helper import visual_mcp
    import httpx
    import json
    enable(env)
    monkeypatch.setenv('COFFEE_LIVE_GUIDE','1')
    env.live.scene_health = Health()
    async def judge(live, **kwargs):
        return {'status':'ok','facts':{}}
    monkeypatch.setattr(visual_mcp,'judge_brew_step',judge)
    env.hooks['/asr'] = lambda request: httpx.Response(200,json={'text':'埃塞俄比亚咖啡一般有什么风味？'})
    def model(request):
        env.live.scene_health.value = {'status':'lost','reason':'view_blurred','revision':3}
        return httpx.Response(200,json={'choices':[{'finish_reason':'stop','message':{'content':'通常有花香与果酸。'}}]})
    env.hooks['/qwen'] = model
    response=env.post()
    assert response.status_code==200
    assert response.json()['state_bound'] is False


def test_trigger_observation_is_reused_through_mcp_for_ok_and_lost(monkeypatch):
    from coffee_helper import visual_mcp
    from coffee_helper.domain import Coach, Observation
    class UnexpectedReader:
        def __init__(self):
            raise AssertionError('the same decision must not invoke vision again')
    monkeypatch.setattr(visual_mcp,'Vision',UnexpectedReader)
    async def run():
        coach=Coach()
        coach.clock=2
        live=SimpleNamespace(coach=coach,epoch=1,active=True,ws=object(),
            resume_needs_confirmation=False,scene_health=Health(),frames=[])
        obs=Observation(2,visible='clear',objects={'dripper':'present','carafe':'present'})
        result=await visual_mcp.judge_brew_step(live,observation=obs)
        assert result['reason']=='triggering_workflow_observation'
        assert result['facts']['dripper']=='present'
        live.scene_health.value={'status':'lost','reason':'apparatus_missing','revision':2}
        obs=Observation(2,visible='absent',objects={'dripper':'absent'})
        result=await visual_mcp.judge_brew_step(live,observation=obs)
        assert result['visual_health']['revision']==2
        assert result['facts']['dripper']=='absent'
        assert result['frame_time']==2
    asyncio.run(run())

def test_alert_delivery_retries_after_user_turn_and_only_acks_current_audio(monkeypatch, tmp_path):
    import json
    monkeypatch.setenv('COFFEE_LIVE_GUIDE','1')
    monkeypatch.setattr(server,'ROOT',tmp_path)
    async def run():
        live=server.Live(SimpleNamespace(),Recipe(),'test')
        live.scene_health=Health()
        live.scene_health.value={'status':'lost','reason':'view_occluded','revision':2}
        live.visual_alert_episode=1
        sent=[]
        async def send(value): sent.append(value)
        async def answer(current,question,**kwargs): return '请把镜头对准滤杯。',server.dialogue_signature(current)
        async def synthesize(value): return {'url':'/audio/test.wav'}
        live.send=send
        live.speech.synthesize=synthesize
        monkeypatch.setattr(server,'guide_respond',answer)
        live.queue_visual_alert()
        live.start_guidance()
        await asyncio.gather(live.proactive_task)
        first=live.visual_delivery['id']
        assert ('visual',1) not in live.proactive_phases
        live.voice_active=True
        live.dialogue_generation+=1
        live.start_guidance()
        assert live.visual_delivery is None
        assert live.pending_guidance
        live.voice_active=False
        live.start_guidance()
        await asyncio.gather(live.proactive_task)
        current=live.visual_delivery['id']
        assert current!=first
        async def acknowledge(identifier,state):
            await live.receive({'text':json.dumps({'type':'playback','visual_alert_id':identifier,'state':state})})
        await acknowledge(first,'ended')
        assert live.visual_delivery['id']==current
        await acknowledge(current,'started')
        live.start_guidance()
        assert len([x for x in sent if x['type']=='speech'])==2
        await acknowledge(current,'ended')
        assert ('visual',1) in live.proactive_phases
        live.start_guidance()
        assert live.pending_guidance is None
        await live.close()
    asyncio.run(run())


def test_observation_override_rejects_stale_phase_or_session(monkeypatch):
    from coffee_helper import visual_mcp
    from coffee_helper.domain import Coach,Observation,Phase
    async def run():
        for status in ('ok','lost'):
            coach=Coach();coach.clock=20;coach.phase=Phase.RINSE;coach.phase_since=18
            live=SimpleNamespace(coach=coach,epoch=1,active=True,ws=object(),resume_needs_confirmation=False,scene_health=Health(),frames=[])
            live.scene_health.value={'status':status,'reason':'view_occluded' if status=='lost' else None,'revision':4}
            old=Observation(16,visible='clear',objects={'dripper':'present'})
            result=await visual_mcp.judge_brew_step(live,observation=old)
            assert result['status']=='unknown' and result['facts']=={}
            current=Observation(20,visible='clear',objects={'dripper':'present'})
            server_mcp=visual_mcp.visual_server(live,current)
            live.epoch=2
            from mcp import Client
            async with Client(server_mcp,mode='legacy') as client:
                reply=await client.call_tool('judge_brew_step',{})
                result=reply.structured_content
                if result is None:
                    import json
                    result=json.loads(reply.content[0].text)
            assert result['facts']=={}
    asyncio.run(run())

def test_discarded_audio_is_retried_once_ready_and_old_ack_is_ignored(monkeypatch, tmp_path):
    monkeypatch.setenv('COFFEE_LIVE_GUIDE','1')
    monkeypatch.setattr(server,'ROOT',tmp_path)
    async def run():
        live=server.Live(SimpleNamespace(),Recipe(),'test')
        live.scene_health=Health()
        live.scene_health.value={'status':'lost','reason':'view_blurred','revision':2}
        live.visual_alert_episode=1
        async def send(value): pass
        async def answer(current,question,**kwargs): return '请稳住镜头。',server.dialogue_signature(current)
        async def synthesize(value): return {'url':'/audio/test.wav'}
        monkeypatch.setattr(server,'guide_respond',answer)
        live.send=send;live.speech.synthesize=synthesize
        live.queue_visual_alert();live.start_guidance()
        await asyncio.gather(live.proactive_task)
        old=live.visual_delivery['id']
        live.visual_playback({'visual_alert_id':old,'state':'discarded'})
        assert live.visual_delivery is None
        assert ('visual',1) not in live.proactive_phases
        await asyncio.sleep(1.01)
        live.start_guidance()
        await asyncio.gather(live.proactive_task)
        new=live.visual_delivery['id']
        assert new!=old
        live.visual_playback({'visual_alert_id':old,'state':'ended'})
        assert live.visual_delivery['id']==new
        live.visual_playback({'visual_alert_id':new,'state':'started'})
        live.visual_playback({'visual_alert_id':new,'state':'ended'})
        assert ('visual',1) in live.proactive_phases
        await live.close()
    asyncio.run(run())

def test_three_discards_bound_the_number_of_model_calls(monkeypatch, tmp_path):
    monkeypatch.setenv('COFFEE_LIVE_GUIDE','1')
    monkeypatch.setattr(server,'ROOT',tmp_path)
    async def run():
        live=server.Live(SimpleNamespace(),Recipe(),'test')
        live.scene_health=Health()
        live.scene_health.value={'status':'lost','reason':'view_blurred','revision':2}
        live.visual_alert_episode=1
        calls=[]
        async def send(value): pass
        async def answer(current,question,**kwargs):
            calls.append(question)
            return '请稳住镜头。',server.dialogue_signature(current)
        async def synthesize(value): return {'url':'/audio/test.wav'}
        monkeypatch.setattr(server,'guide_respond',answer)
        live.send=send;live.speech.synthesize=synthesize
        live.queue_visual_alert()
        for attempt in range(3):
            live.guidance_retry_at=0
            live.start_guidance()
            await asyncio.gather(live.proactive_task)
            identifier=live.visual_delivery['id']
            live.visual_playback({'visual_alert_id':identifier,'state':'discarded'})
        live.guidance_retry_at=0
        live.start_guidance()
        await asyncio.sleep(0)
        assert len(calls)==3
        assert live.pending_guidance is None
        assert live.visual_delivery is None
        await live.close()
    asyncio.run(run())


def test_pending_old_phase_is_discarded_after_user_turn(monkeypatch, tmp_path):
    from coffee_helper.domain import Phase
    monkeypatch.setenv('COFFEE_LIVE_GUIDE','1')
    monkeypatch.setattr(server,'ROOT',tmp_path)
    async def run():
        live=server.Live(SimpleNamespace(),Recipe(),'test')
        live.scene_health=Health()
        calls=[]
        async def answer(current,question,**kwargs):
            calls.append(question)
            return '旧的步骤提示',server.dialogue_signature(current)
        monkeypatch.setattr(server,'guide_respond',answer)
        live.voice_active=True
        live.pending_guidance=(('acquire',0),Event(0,'speech','start','acquire','旧步骤'))
        live.coach.phase=Phase.GROUNDS
        live.coach.phase_since=3
        live.voice_active=False
        live.start_guidance()
        await asyncio.sleep(0)
        assert calls==[]
        assert live.pending_guidance is None
        await live.close()
    asyncio.run(run())
