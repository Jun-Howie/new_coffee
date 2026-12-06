"""The live guide routes speech through the main model and visual MCP result."""
import asyncio
import json
import sys
from types import SimpleNamespace

import pytest

from coffee_helper import dialogue
from coffee_helper.domain import Event, Observation, Phase, SAY
from test_voice import env, enable


def install_visual(monkeypatch, calls):
    async def judge(live, *, refresh=False):
        calls.append((live.coach.phase.value, refresh))
        return {'status': 'observed', 'phase': live.coach.phase.value,
                'facts': {'paper': 'present'}, 'fresh': True}
    monkeypatch.setitem(sys.modules, 'coffee_helper.visual_mcp', SimpleNamespace(judge_brew_step=judge))


def test_live_question_reaches_main_model_with_visual_tool_and_does_not_advance(env, monkeypatch):
    enable(env)
    monkeypatch.setenv('COFFEE_LIVE_GUIDE', '1')
    calls = []
    install_visual(monkeypatch, calls)
    env.live.coach.phase = Phase.RINSE
    env.hooks['/asr'] = lambda request: __import__('httpx').Response(200, json={'text': '为什么要润纸？'})
    def answer(request):
        payload = json.loads(request.content)
        assert any(message['role'] == 'tool' and 'paper' in message['content'] for message in payload['messages'])
        assert '最多一个问题' in payload['messages'][0]['content']
        return __import__('httpx').Response(200, json={'choices': [{'finish_reason': 'stop', 'message': {
            'content': '润湿后滤纸更贴合杯壁。你想再看一遍示范吗？'}}]})
    env.hooks['/qwen'] = answer
    reply = env.post()
    assert reply.status_code == 200
    assert calls == [('rinse', False)]
    assert env.live.coach.phase == Phase.RINSE
    assert [request.url.path for request in env.calls] == ['/asr', '/qwen', '/tts']
    assert env.client.get('/api/voice/config').json()['live_guide'] is True
    assert env.client.get('/api/speech/catalog').json()['clips'] == {}



def test_live_visual_question_asks_tool_for_a_fresh_judgment(env, monkeypatch):
    enable(env)
    monkeypatch.setenv('COFFEE_LIVE_GUIDE', '1')
    calls = []
    install_visual(monkeypatch, calls)
    env.hooks['/asr'] = lambda request: __import__('httpx').Response(200, json={'text': '这个是滤杯吗？'})
    assert env.post().status_code == 200
    assert calls == [('acquire', True)]


def test_live_question_cancels_pending_proactive_generation(env, monkeypatch):
    enable(env)
    monkeypatch.setenv('COFFEE_LIVE_GUIDE', '1')
    install_visual(monkeypatch, [])
    class Pending:
        cancelled = False
        def done(self):return False
        def cancel(self):self.cancelled = True
    pending = Pending()
    env.live.proactive_task = pending
    assert env.post().status_code == 200
    assert pending.cancelled


def test_proactive_once_per_phase_and_uses_main_model(env, monkeypatch):
    from coffee_helper import server
    monkeypatch.setenv('COFFEE_LIVE_GUIDE', '1')
    calls=[]
    async def answer(live, question, *, proactive=False, check=lambda: None):
        check(); calls.append(proactive)
        return '先把滤杯放稳，你的滤纸准备好了吗？', dialogue.dialogue_signature(live)
    monkeypatch.setattr(server, 'guide_respond', answer)
    async def run():
        live = server.Live(SimpleNamespace(send_json=lambda value: None), env.live.coach.recipe, 'test')
        messages=[]
        async def send(value):messages.append(value)
        async def synthesize(value):return {'url':'/audio/test.wav', 'text':value}
        live.send=send;live.speech.synthesize=synthesize
        live.coach.events.extend([Event(0,'speech','start','acquire','old start'), Event(0,'speech','setup','acquire','old setup')])
        await live.publish()
        await asyncio.gather(*tuple(live.audio_tasks))
        spoken, = [row for row in messages if row['type']=='speech']
        state, = [row for row in messages if row['type']=='state']
        context = state['state']['proactive_context']
        assert spoken['event']['phase'] == state['state']['phase']
        assert spoken['event']['payload']['phase_since'] == context['phase_since']
        assert spoken['event']['payload']['turn'] == context['turn']
        assert 'correction' not in spoken['event']['payload']
        live.coach.events.append(Event(0,'speech','idle','acquire','old repeat'))
        await live.publish()
        await asyncio.gather(*tuple(live.audio_tasks))
        assert calls == [True]
        await live.close()
    asyncio.run(run())


def test_pouring_suppresses_routine_but_preserves_distinct_corrections(env, monkeypatch):
    from coffee_helper import server
    monkeypatch.setenv('COFFEE_LIVE_GUIDE', '1')
    calls=[]
    async def answer(live, question, *, proactive=False, check=lambda: None):
        check(); calls.append(question)
        return '请先停水。', dialogue.dialogue_signature(live)
    monkeypatch.setattr(server, 'guide_respond', answer)
    async def run():
        live=server.Live(SimpleNamespace(),env.live.coach.recipe,'test')
        live.scene_health._set('ok',None)
        live.coach.phase=Phase.POURING
        live.coach.clock=2
        live.coach.deadline=30
        live.coach.last_visible=2
        live.coach.history=[Observation(2,visible='clear',scene_issue='overflow')]
        sent=[]
        async def send(value):sent.append(value)
        async def synthesize(value):return {'url':'/audio/test.wav'}
        live.send=send;live.speech.synthesize=synthesize
        # A routine announcement that already ran must not consume correction keys.
        live.proactive_phases.add(('pouring',0.))
        for key in ('pour_long','early','overflow','overflow'):
            live.coach.events.append(Event(2,'speech',key,'pouring',key))
            await live.publish()
            await asyncio.gather(*tuple(live.audio_tasks))
        assert calls==['early','overflow']
        spoken=[row['event'] for row in sent if row['type']=='speech']
        assert len(spoken)==2
        assert all(event['payload']['correction'] is True for event in spoken)
        assert {'early','overflow'}<=set(live.coach.snapshot()['valid_reminders'])
        live.coach.clock=31
        live.coach.history=[Observation(31,visible='clear',scene_issue='none')]
        assert not {'early','overflow'} & set(live.coach.snapshot()['valid_reminders'])
        await live.close()
    asyncio.run(run())


@pytest.mark.parametrize('change', ['phase','resolved'])
def test_pending_correction_revalidated_after_generation(env, monkeypatch, change):
    from coffee_helper import server
    monkeypatch.setenv('COFFEE_LIVE_GUIDE', '1')
    async def run():
        live=server.Live(SimpleNamespace(),env.live.coach.recipe,'test')
        live.scene_health._set('ok',None)
        live.coach.phase=Phase.POURING
        live.coach.clock=2
        live.coach.deadline=30
        sent=[];synthesized=[]
        async def send(value):sent.append(value)
        async def synthesize(value):synthesized.append(value);return {'url':'/audio/test.wav'}
        async def answer(current, question, **kwargs):
            if change=='phase':current.coach.phase=Phase.WAIT
            else:current.coach.clock=31
            return '请先停水。',dialogue.dialogue_signature(current)
        live.send=send;live.speech.synthesize=synthesize
        monkeypatch.setattr(server,'guide_respond',answer)
        event=Event(2,'speech','early','pouring','early')
        task=asyncio.create_task(live.speak_proactive(event,live.guidance_key(event)))
        with pytest.raises(asyncio.CancelledError):await task
        assert synthesized==[]
        assert not [row for row in sent if row['type']=='speech']
        await live.close()
    asyncio.run(run())


def test_bloom_observation_prompt_is_once_and_preserves_timer(env, monkeypatch):
    from coffee_helper import server
    monkeypatch.setenv('COFFEE_LIVE_GUIDE','1')
    calls=[]
    async def answer(current,question,**kwargs):
        calls.append(question)
        return SAY['bloom'],dialogue.dialogue_signature(current)
    monkeypatch.setattr(server,'guide_respond',answer)
    async def run():
        live=server.Live(SimpleNamespace(),env.live.coach.recipe,'test')
        live.scene_health._set('ok',None)
        live.coach.phase=Phase.WAIT
        live.coach.deadline=37
        live.coach.clock=7
        async def send(value):pass
        async def synthesize(value):return {'url':'/audio/test.wav'}
        live.send=send;live.speech.synthesize=synthesize
        for _ in range(2):
            live.coach.events.append(Event(7,'speech','bloom','wait',SAY['bloom']))
            await live.publish()
            await asyncio.gather(*tuple(live.audio_tasks))
        assert calls==[SAY['bloom']]
        assert '有没有小气泡' in calls[0]
        assert live.coach.deadline==37 and live.coach.phase==Phase.WAIT
        events=live.coach.tick(37)
        assert any(event.key=='ready' for event in events)
        await live.close()
    asyncio.run(run())


@pytest.mark.parametrize('key,apparatus', [('missing_paper','unfiltered'),('missing_grounds','paper')])
def test_equipment_correction_validity_updates_when_observation_resolves(env,key,apparatus):
    coach=env.live.coach
    coach.phase=Phase.FIRST
    coach.clock=coach.last_observed=3
    coach.last_visible=3
    coach.history=[Observation(t,visible='clear',apparatus=apparatus,flow='yes') for t in (2,3)]
    assert key in coach.snapshot()['valid_reminders']
    coach.clock=coach.last_observed=4
    coach.history.append(Observation(4,visible='clear',apparatus='grounds',flow='no'))
    assert key not in coach.snapshot()['valid_reminders']


def test_stale_pouring_correction_does_not_discard_new_bloom_after_user_turn(env, monkeypatch):
    from coffee_helper import server
    monkeypatch.setenv('COFFEE_LIVE_GUIDE','1')
    calls=[]
    async def answer(current,question,**kwargs):
        calls.append(question)
        return SAY['bloom'],dialogue.dialogue_signature(current)
    monkeypatch.setattr(server,'guide_respond',answer)
    async def run():
        live=server.Live(SimpleNamespace(),env.live.coach.recipe,'test')
        live.scene_health._set('ok',None)
        live.coach.phase=Phase.POURING
        live.coach.clock=2
        live.coach.deadline=30
        live.voice_active=True
        sent=[]
        async def send(value):sent.append(value)
        async def synthesize(value):return {'url':'/audio/test.wav'}
        live.send=send;live.speech.synthesize=synthesize
        early=Event(2,'speech','early','pouring','early')
        live.coach.events.append(early)
        await live.publish()
        assert live.pending_guidance[1] is early
        live.coach.clock=4
        live.coach.transition(Phase.WAIT,'first_pour_end_confirmed')
        live.coach.events.append(Event(4,'speech','bloom','wait',SAY['bloom']))
        await live.publish()
        assert live.pending_guidance[1].key=='bloom'
        assert calls==[]
        live.voice_active=False
        live.start_guidance()
        await asyncio.gather(*tuple(live.audio_tasks))
        assert calls==[SAY['bloom']]
        assert len([row for row in sent if row['type']=='speech'])==1
        await live.close()
    asyncio.run(run())


def test_physical_safety_reminder_takes_precedence_over_timing_corrections(env, monkeypatch):
    from coffee_helper import server
    monkeypatch.setenv('COFFEE_LIVE_GUIDE','1')
    calls=[]
    async def answer(current,question,**kwargs):
        calls.append(question)
        return '请先停水。',dialogue.dialogue_signature(current)
    monkeypatch.setattr(server,'guide_respond',answer)
    async def run():
        live=server.Live(SimpleNamespace(),env.live.coach.recipe,'test')
        live.scene_health._set('ok',None)
        live.coach.phase=Phase.POURING
        live.coach.clock=2
        live.coach.deadline=30
        live.coach.pour_count=live.coach.recipe.pours
        live.coach.last_visible=2
        live.coach.history=[Observation(2,visible='clear',scene_issue='overflow')]
        async def send(value):pass
        async def synthesize(value):return {'url':'/audio/test.wav'}
        live.send=send;live.speech.synthesize=synthesize
        live.coach.events.extend(Event(2,'speech',key,'pouring',key)
                                 for key in ('early','overflow','extra'))
        await live.publish()
        await asyncio.gather(*tuple(live.audio_tasks))
        assert calls==['overflow']
        await live.close()
    asyncio.run(run())
