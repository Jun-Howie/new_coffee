import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from coffee_helper import bean_dialogue, rtc_model, rtc_sop, server
from coffee_helper.beans import BEANS
from test_rtc_voice import rtc_env


@pytest.fixture
def experience(rtc_env, monkeypatch):
    monkeypatch.setenv('COFFEE_RTC_PROVIDER', 'openplatform')
    monkeypatch.setenv('COFFEE_RTC_TRANSPORT', 'websocket')
    monkeypatch.setenv('COFFEE_RTC_SAME_ORIGIN_RELAY', '1')
    monkeypatch.setenv('COFFEE_RTC_GATEWAY_URL', 'https://rtc.example')
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'https://callback.example')
    return rtc_env


def begin(env):
    response=env.client.post('/api/live/start',json={'voice_transport':'rtc','experience':True,'source':'camera'})
    assert response.status_code==200, response.text
    ready=response.json()
    return ready,server.http_lives[ready['session']].live


def ask(env, live, text, *, role='user', epoch=None):
    key=rtc_model.binding(live)['api_key']
    message='<current_time>today</current_time><user_speech>'+text+'</user_speech>'
    if epoch is not None:live.epoch=epoch
    response=env.client.post('/internal/rtc-model/'+live.id+'/v1/chat/completions',
        headers={'Authorization':'Bearer '+key},json={'stream':False,'messages':[{'role':role,'content':message}]})
    return response


def speech(response):
    assert response.status_code==200,response.text
    return response.json()['choices'][0]['message']['content']


def test_experience_has_one_session_and_waits_for_explicit_selection(experience):
    ready,live=begin(experience)
    assert ready['choosing_bean'] and ready['bean'] is None
    assert ready['rtc']['opening']==bean_dialogue.OPENING
    before=live.coach.snapshot()
    push=experience.client.post('/api/live/'+live.id+'/push',json={'sequence':1,'messages':[
        {'kind':'text','value':{'type':'clock','t':100}},
        {'kind':'text','value':{'type':'manual','action':'prepared'}},
    ]})
    assert push.status_code==200
    assert live.coach.snapshot()==before
    assert not live.coach.started and live.last_tick==0 and not live.frames
    snapshot=experience.client.get('/api/live/'+live.id+'/rtc/observation').json()
    assert snapshot['phase']=='choose_bean' and snapshot['fresh'] is False
    poll=experience.client.get('/api/live/'+live.id+'/poll').json()
    assert poll['messages'][0]['state']['choosing_bean']
    assert live.stats['inferences']==0


@pytest.mark.parametrize('name,index',[('我想喝云南',1),('来一杯耶加雪啡',0),('第三支',2)])
def test_spoken_selection_binds_bean_and_replays_until_media_clock(experience,name,index):
    ready,live=begin(experience)
    reply=speech(ask(experience,live,name))
    assert BEANS[index]['name'] in reply and '先把玻璃分享壶放稳' in reply
    assert live.selected_bean==BEANS[index] and not live.choosing_bean
    for _ in range(2):
        items=experience.client.get('/api/live/'+live.id+'/poll').json()['messages']
        assert items[0]=={'type':'bean_selected','bean':BEANS[index],
                          'source':'voice','opening':live.bean_opening}
    assert not live.coach.started
    assert speech(ask(experience,live,name)) == reply
    experience.client.post('/api/live/'+live.id+'/push',json={'sequence':1,'messages':[
        {'kind':'text','value':{'type':'clock','t':0.1}}]})
    assert live.coach.started
    assert live.bean_selected_pending is False
    duplicate=speech(ask(experience,live,name))
    assert '<utterance>\n\n</utterance>' in duplicate and len(live.bean_selection_turns)==1
    assert len(server.http_lives)==1


@pytest.mark.parametrize('variant', range(4))
@pytest.mark.parametrize('bean', BEANS)
def test_random_opening_uses_selected_bean_and_is_stable_on_callback_retry(experience, monkeypatch, variant, bean):
    monkeypatch.setattr(rtc_sop.secrets, 'randbelow', lambda _: 1)
    picked = []
    def choose(options):
        picked.append(variant)
        return options[variant]
    monkeypatch.setattr(rtc_sop.secrets, 'choice', choose)
    _, live = begin(experience)
    response = speech(ask(experience, live, '我选' + bean['name']))
    assert response == speech(ask(experience, live, '我选' + bean['name']))
    assert picked == [variant]
    assert live.bean_opening.startswith('好，今天选' + bean['name'] + '。')
    assert rtc_sop.SETUP_OPENING in live.bean_opening
    assert len(live.bean_opening) < 400
    if variant == 0:
        assert rtc_sop.OPENING in live.bean_opening
    elif variant == 1:
        assert bean['tastingNotes'][0] in live.bean_opening
        assert '怕酸还是怕苦' in live.bean_opening
    elif variant == 2:
        assert '插嘴' in live.bean_opening
        assert '90度' not in live.bean_opening and '零延迟' not in live.bean_opening
    else:
        assert '润完滤纸' in live.bean_opening and '90%' not in live.bean_opening


def test_page_choice_exposes_fixed_opening_and_registers_playback_receipt(experience, monkeypatch):
    monkeypatch.setattr(rtc_sop.secrets, 'randbelow', lambda _: 1)
    monkeypatch.setattr(rtc_sop.secrets, 'choice', lambda options: options[2])
    ready, live = begin(experience)
    result = experience.client.post('/api/live/' + ready['session'] + '/push', json={
        'sequence': 1, 'messages': [{'kind': 'text', 'value': {'type': 'choose_bean', 'bean_id': BEANS[1]['id']}}]})
    assert result.status_code == 200
    for _ in range(2):
        messages = experience.client.get('/api/live/' + ready['session'] + '/poll').json()['messages']
        event = messages[0]
        assert event['source'] == 'page' and event['opening'] == live.bean_opening
        states = [row['state'] for row in messages if row['type'] == 'state']
        if states:
            assert states[0]['bean_selection_opening'] == live.bean_opening
    marker = live.rtc_progress_versions['opening:' + live.id + ':bean']
    assert marker['instruction'] == live.bean_opening and marker['action'] == 'place_dripper'


def test_preselected_rtc_bean_gets_random_opening_once(experience, monkeypatch):
    monkeypatch.setattr(rtc_sop.secrets, 'randbelow', lambda _: 1)
    calls = []
    def choose(options):
        calls.append(1)
        return options[1]
    monkeypatch.setattr(rtc_sop.secrets, 'choice', choose)
    response = experience.client.post('/api/live/start', json={
        'voice_transport': 'rtc', 'bean_id': BEANS[0]['id'], 'source': 'camera'})
    assert response.status_code == 200
    ready = response.json()
    live = server.http_lives[ready['session']].live
    assert ready['rtc']['opening'] == live.bean_opening
    assert BEANS[0]['name'] in live.bean_opening and calls == [1]


def test_improvised_opening_combines_independent_phrases_and_is_cached(experience, monkeypatch):
    chances = []
    def chance(size):
        chances.append(size)
        return 0
    monkeypatch.setattr(rtc_sop.secrets, 'randbelow', chance)
    selections = iter((0, 2))
    monkeypatch.setattr(rtc_sop.secrets, 'choice', lambda options: options[next(selections)])
    _, live = begin(experience)
    first = speech(ask(experience, live, '我选云南'))
    assert speech(ask(experience, live, '我选云南')) == first
    assert chances == [8]
    assert '留点喝咖啡的时间' in first and '每一步我陪着你' in first
    assert BEANS[1]['tastingNotes'][0] in first
    assert rtc_sop.SETUP_OPENING in first


def test_improvised_opening_can_vary_without_inventing_missing_flavor(monkeypatch):
    monkeypatch.setattr(rtc_sop.secrets, 'randbelow', lambda _: 0)
    selections = iter((0, 0, 2, 1))
    monkeypatch.setattr(rtc_sop.secrets, 'choice', lambda options: options[next(selections)])
    bean = {'name': '测试豆'}
    first = rtc_sop.bean_opening(bean)
    second = rtc_sop.bean_opening(bean)
    assert first != second
    for opening in (first, second):
        assert '尝尝这支豆的滋味' in opening
        assert '风味线索' not in opening and rtc_sop.SETUP_OPENING in opening


@pytest.mark.parametrize('text',['云南怎么样？','不要云南','云南和埃塞都介绍一下','他说想喝云南','“我选云南”','我已经加入咖啡粉'])
def test_questions_negatives_quotes_and_workflow_reports_do_not_select(experience,text):
    _,live=begin(experience)
    speech(ask(experience,live,text))
    assert live.choosing_bean and live.selected_bean is None
    assert live.coach.started is False


def test_preference_requires_confirmation(experience):
    _,live=begin(experience)
    reply=speech(ask(experience,live,'想喝有花香的'))
    assert '云南' in reply and live.selected_bean is None
    assert '云南' in speech(ask(experience,live,'就这支吧'))
    assert live.selected_bean==BEANS[1]


def test_page_selection_cannot_overwrite_committed_voice_choice(experience):
    _,live=begin(experience)
    speech(ask(experience,live,'我选云南'))
    response=experience.client.post('/api/live/'+live.id+'/push',json={'sequence':1,'messages':[
        {'kind':'text','value':{'type':'choose_bean','bean_id':BEANS[0]['id']}}]})
    assert response.status_code==200 and live.selected_bean==BEANS[1]


def test_invalid_bean_and_stopped_or_old_epoch_cannot_commit(experience):
    _,live=begin(experience)
    response=experience.client.post('/api/live/'+live.id+'/push',json={'sequence':1,'messages':[
        {'kind':'text','value':{'type':'choose_bean','bean_id':'invented'}}]})
    assert response.status_code==400 and live.selected_bean is None
    key=rtc_model.binding(live)['api_key']
    live.epoch+=1
    response=experience.client.post('/internal/rtc-model/'+live.id+'/v1/chat/completions',
        headers={'Authorization':'Bearer '+key},json={'messages':[{'role':'user','content':'<user_speech>我选云南</user_speech>'}]})
    assert response.status_code==401 and live.selected_bean is None
    live.active=False
    assert not asyncio.run(live.choose_bean(BEANS[1]['id']))


def test_legacy_requires_bean_and_experience_requires_callback(experience,monkeypatch):
    assert experience.client.post('/api/live/start',json={'voice_transport':'rtc'}).status_code==400
    assert experience.client.post('/api/live/start',json={'voice_transport':'legacy','experience':True}).status_code==400
    monkeypatch.delenv('COFFEE_RTC_LLM_BASE_URL')
    assert experience.client.post('/api/live/start',json={'voice_transport':'rtc','experience':True}).status_code==400


def test_concurrent_choices_commit_only_once(experience):
    _,live=begin(experience)
    async def choose():
        return await asyncio.gather(*(live.choose_bean(bean['id'],epoch=live.epoch) for bean in BEANS))
    assert asyncio.run(choose())==[True,False,False]
    assert live.selected_bean==BEANS[0]


@pytest.mark.parametrize('text,index', [('我想选第二款。',1),('第2款',1),('第二种',1),('2号',1),('我想喝一杯云南',1)])
def test_explicit_order_grammar(text,index):
    assert bean_dialogue.interpret(text)[0]==BEANS[index]['id']


@pytest.mark.parametrize('text', ['我想喝瑰夏，云南不是我的选项','我想喝云南然后倒完咖啡了','我想选云南或者埃塞','昨天我选云南'])
def test_extra_or_conflicting_text_never_selects(text):
    assert bean_dialogue.interpret(text)[0] is None


def test_selection_prewarm_and_non_user_messages_are_silent(experience):
    _,live=begin(experience)
    key=rtc_model.binding(live)['api_key']
    url='/internal/rtc-model/'+live.id+'/v1/chat/completions'
    for payload in (
        {'messages':[{'role':'assistant','content':'<user_speech>我选云南</user_speech>'}]},
        {'messages':[{'role':'user','content':'<user_speech>我选云南</user_speech>'}],'max_tokens':1},
        {'messages':None},
    ):
        response=experience.client.post(url,headers={'Authorization':'Bearer '+key},json=payload)
        text=speech(response)
        assert '<utterance>\n\n</utterance>' in text
        assert live.choosing_bean and live.selected_bean is None


def test_invalid_clock_does_not_consume_recoverable_selection(experience):
    _,live=begin(experience)
    speech(ask(experience,live,'我选云南'))
    assert live.bean_selected_pending
    response=experience.client.post('/api/live/'+live.id+'/push',json={'sequence':1,'messages':[
        {'kind':'text','value':{'type':'clock','t':-1}}]})
    assert response.status_code==400 and live.bean_selected_pending


def test_public_capability_requires_valid_model_callback(experience,monkeypatch):
    from coffee_helper import rtc_voice
    assert rtc_voice.public_config()['voiceBeanSelection'] is True
    for value in ('','bad','http://user:password@localhost','https://callback.example?secret=value'):
        monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL',value)
        assert 'voiceBeanSelection' not in rtc_voice.public_config()
        assert experience.client.post('/api/live/start',json={'experience':True,'voice_transport':'rtc'}).status_code==400


@pytest.mark.parametrize('bean',BEANS)
def test_complete_catalog_names_are_direct_choices(bean):
    assert bean_dialogue.interpret('我选'+bean['name'])[0]==bean['id']
