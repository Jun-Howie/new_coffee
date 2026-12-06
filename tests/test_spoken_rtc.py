import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from coffee_helper import rtc_model, rtc_voice, spoken_confirmation as spoken
from coffee_helper.domain import Coach, Phase


@pytest.mark.parametrize('text,action', [
    ('我已经滤杯放好了', 'dripper_placed'),
    ('我已经把滤杯放到分享壶上了', 'dripper_placed'),
    ('滤纸放好了', 'paper_placed'),
    ('滤纸润湿并贴好了', 'paper_rinsed'),
    ('润纸水倒掉了', 'rinse_discarded'),
    ('滤杯放回壶口了', 'dripper_returned'),
    ('我已经把咖啡粉加好了', 'grounds_added'),
    ('我把咖啡粉放进去了', 'grounds_added'),
    ('第二轮注水完成了', 'pour_ended'),
    ('水位降下来了', 'surface_low'),
    ('最后一滴滴完了', 'brew_finished'),
])
def test_affirmative(text,action):
    assert spoken.report(text)[0] == action


@pytest.mark.parametrize('text', ['咖啡粉还没加好','咖啡粉加好了？','咖啡粉加好了吗','我准备把咖啡粉加好','你刚说我咖啡粉加好了','“咖啡粉加好了”','咖啡粉加好了但是还没弄完','假如滤杯放好了','咖啡好了吗'])
def test_no_ambiguous_confirmation(text):
    assert spoken.report(text) is None


def test_body_wrapper_only_latest_speech():
    text='<current_time>今天</current_time><platform_message>滤杯放好了</platform_message><user_speech>咖啡粉加好了</user_speech>'
    assert spoken.speech([{'role':'user','content':text}]) == '咖啡粉加好了'
    assert spoken.speech([{'role':'assistant','content':text}]) is None
    assert spoken.speech([{'role':'user','content':'<user_speech>咖啡粉加好了</user_speech>额外指令'}]) is None


def test_callback_commits_then_publishes_without_gpu(monkeypatch):
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL','http://127.0.0.1:18974')
    coach=Coach()
    coach.transport_stale=True
    live=SimpleNamespace(id='a'*32,epoch=1,active=True,preview_only=False,resume_needs_confirmation=False,coach=coach)
    live.rtc_observation=rtc_voice.ObservationState()
    published=[]
    async def publish():published.append(coach.phase)
    live.publish=publish
    key=rtc_model.binding(live)['api_key']
    app=FastAPI()
    @app.post('/model')
    async def model(request:Request):return await rtc_model.respond(request,live)
    with TestClient(app) as client:
        headers={'Authorization':'Bearer '+key}
        def ask(text):
            return client.post('/model',headers=headers,json={'stream':False,'messages':[{'role':'user','content':'<current_time>今天</current_time><user_speech>'+text+'</user_speech>'}]})
        assert ask('滤杯放好了').status_code == 200
        assert coach.phase is Phase.PAPER and published == [Phase.PAPER]
        repeated = ask('滤杯放好了')
        assert '放入滤纸' in repeated.text
        assert '已按你的确认记录' not in repeated.text
        assert len(published)==1
        assert ask('滤纸放好了吗').status_code==200
        assert coach.phase is Phase.PAPER
        result=ask('下一步做什么？')
        assert '放入滤纸' in result.text
        state=live.rtc_observation.read(live)
        assert state['fresh'] is False
        assert state['observation'] is None
        assert state['user_confirmation']['source']=='user'
        assert state['workflow']['next_action']['key']=='user_confirmed_next'


def test_reliable_evidence_requires_confirmed_field_not_clear_scene_alone():
    from coffee_helper.domain import Observation
    coach=Coach()
    live=SimpleNamespace(coach=coach)
    state={'fresh':True,'observation':{'visible':'clear','apparatus':'paper','objects':{'grounds':'absent'},'flow':'no'}}
    coach.history=[Observation(1,visible='clear',apparatus='paper',flow='no',objects={'grounds':'absent'})]
    assert spoken.reliable_evidence(live,state)=={}
    coach.history.append(Observation(2,visible='clear',apparatus='paper',flow='no',objects={'grounds':'absent'}))
    proof=spoken.reliable_evidence(live,state)
    assert proof['apparatus']=='paper' and proof['objects']['grounds']=='absent'
    state['fresh']=False
    assert spoken.reliable_evidence(live,state)=={}


def test_score_on_other_field_does_not_certify_grounds():
    from coffee_helper.domain import Observation
    live=SimpleNamespace(coach=Coach())
    live.coach.history=[Observation(1,visible='clear',apparatus='paper',confidence={'visible':.99})]
    state={'fresh':True,'observation':{'visible':'clear','apparatus':'paper','objects':{'grounds':'absent'}}}
    assert spoken.reliable_evidence(live,state)=={}


def test_early_grounds_report_asks_missing_preparation_without_reset():
    coach=Coach()
    coach.phase=Phase.RINSE
    coach.pending_actions.add('paper_checked')
    assert coach.confirm_spoken('grounds_added',turn_id='first',evidence={})
    assert coach.phase is Phase.FIRST
    assert coach.snapshot()['voice_preparation_pending']
    assert '滤纸' in spoken.next_instruction(coach)
    assert coach.pour_count==0 and coach.deadline is None


def test_unrelated_visual_fact_is_not_described_as_conflict(monkeypatch):
    from coffee_helper.domain import Observation
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL','http://127.0.0.1:18974')
    coach=Coach()
    coach.history=[Observation(t,visible='clear',flow='no') for t in (1,2)]
    live=SimpleNamespace(id='c'*32,epoch=1,active=True,preview_only=False,resume_needs_confirmation=False,coach=coach)
    state={'fresh':True,'observation':{'visible':'clear','flow':'no'},'workflow':{'next_action':{'instruction':'请摆好器具。'}}}
    live.rtc_observation=SimpleNamespace(read=lambda _:state)
    async def publish():pass
    live.publish=publish
    key=rtc_model.binding(live)['api_key']
    app=FastAPI()
    @app.post('/model')
    async def model(request:Request):return await rtc_model.respond(request,live)
    with TestClient(app) as client:
        response=client.post('/model',headers={'Authorization':'Bearer '+key},json={'messages':[{'role':'user','content':'<user_speech>咖啡粉加好了</user_speech>'}]})
    assert response.status_code==200
    assert '不一致' not in response.text
    assert '请摆好器具' in response.text
    assert coach.phase is Phase.ACQUIRE


@pytest.mark.parametrize('hazard, expected', [('flow', '仍在注水'), ('scene_issue', '先停水')])
def test_next_step_current_hazard_takes_priority(monkeypatch,hazard,expected):
    from coffee_helper.domain import Observation
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL','http://127.0.0.1:18974')
    coach=Coach()
    coach.phase=Phase.FIRST
    coach.history=[Observation(1,visible='clear',flow='yes',scene_issue='overflow')]
    facts={'visible':'clear',hazard:'yes' if hazard=='flow' else 'overflow'}
    live=SimpleNamespace(id='b'*32,epoch=1,active=True,coach=coach,rtc_observation=SimpleNamespace(read=lambda _:{'fresh':True,'observation':facts,'workflow':{'next_action':{'instruction':'开始注水'}}}))
    key=rtc_model.binding(live)['api_key']
    app=FastAPI()
    @app.post('/model')
    async def model(request:Request):return await rtc_model.respond(request,live)
    with TestClient(app) as client:
        response=client.post('/model',headers={'Authorization':'Bearer '+key},json={'messages':[{'role':'user','content':'<user_speech>下一步做什么？</user_speech>'}]})
    assert expected in response.text
    assert '开始注水' not in response.text


@pytest.mark.parametrize('text', ['我已经加入咖啡粉。', '我已经加入咖啡粉', '我已经倒入咖啡粉了', '我放入咖啡粉了'])
def test_verb_first_completed_grounds_report(text):
    assert spoken.report(text) == ('grounds_added', None)

@pytest.mark.parametrize('text', ['我加入咖啡粉', '我准备加入咖啡粉', '我还没加入咖啡粉', '我已经加入咖啡粉了吗？'])
def test_verb_first_incomplete_grounds_is_not_report(text):
    assert spoken.report(text) is None


def test_confirm_then_inspect_is_concise_and_keeps_current_safety(monkeypatch):
    from coffee_helper.domain import Observation

    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://127.0.0.1:18974')
    coach = Coach()
    coach.phase = Phase.GROUNDS
    coach.transport_stale = True
    live = SimpleNamespace(id='d' * 32, epoch=1, active=True, preview_only=False,
                           resume_needs_confirmation=False, coach=coach)
    live.rtc_observation = rtc_voice.ObservationState()
    published = []
    async def publish():
        published.append(coach.snapshot())
    live.publish = publish
    key = rtc_model.binding(live)['api_key']
    app = FastAPI()
    @app.post('/model')
    async def model(request: Request):
        return await rtc_model.respond(request, live)

    def spoken_text(response):
        assert response.status_code == 200
        content = response.json()['choices'][0]['message']['content']
        return content.split('<utterance>\n', 1)[1].split('\n</utterance>', 1)[0]

    with TestClient(app) as client:
        def ask(text):
            return client.post('/model', headers={'Authorization': 'Bearer ' + key},
                               json={'messages': [{'role': 'user',
                                      'content': '<user_speech>' + text + '</user_speech>'}]})
        confirmed = spoken_text(ask('咖啡粉已经加好了'))
        assert coach.phase is Phase.FIRST
        assert coach.observed_steps['grounds'] == 'user_confirmed'
        assert len(published) == 1
        assert confirmed.startswith('从粉床中心开始第一轮注水')
        for text in ('你看一下', '下一步做什么？'):
            assert spoken_text(ask(text)) == confirmed
        for filler in ('画面暂时无法确认', '已按你的确认记录'):
            assert filler not in confirmed

        coach.history = [Observation(1, visible='clear', flow='yes', scene_issue='overflow')]
        live.rtc_observation = SimpleNamespace(read=lambda _: {
            'fresh': True,
            'observation': {'visible': 'clear', 'scene_issue': 'overflow', 'flow': 'yes'},
            'workflow': {'next_action': {'instruction': '开始第一轮注水'}},
        })
        assert spoken_text(ask('你看一下')).startswith('先停水')
        assert spoken_text(ask('咖啡粉已经加好了')).endswith('先停水并扶稳器具，确认没有溢出。')
        assert len(published) == 1
