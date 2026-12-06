import asyncio
import json

import pytest
from starlette.requests import Request

from coffee_helper import bean_semantics, rtc_model, server
from coffee_helper.beans import BEANS
from test_rtc_voice import rtc_env
from test_voice_bean_experience import experience, begin, ask, speech


@pytest.mark.parametrize('text,index', [
    ('能麻烦你给我冲一杯云南产的那款吗？',1),
    ('我不想喝云南了，换成哥伦比亚吧',2),
    ('我今天就尝尝耶加雪啡那支，帮我做一杯',0),
])
def test_semantic_choice_uses_current_user_text(experience, monkeypatch, text, index):
    calls=[]
    async def classify(value, proposed, **kwargs):
        calls.append((value,proposed))
        return 'choose',BEANS[index]['id']
    monkeypatch.setattr(bean_semantics,'classify',classify)
    _,live=begin(experience)
    result=speech(ask(experience,live,text))
    assert calls==[(text,None)]
    assert live.selected_bean==BEANS[index]
    assert BEANS[index]['name'] in result
    assert '先把玻璃分享壶放稳' in result


def test_direct_choice_skips_semantic_call(experience,monkeypatch):
    async def unexpected(*args):
        raise AssertionError('direct choice should not call model')
    monkeypatch.setattr(bean_semantics,'classify',unexpected)
    _,live=begin(experience)
    speech(ask(experience,live,'我选云南'))
    assert live.selected_bean==BEANS[1]


@pytest.mark.parametrize('decision', [None,('unclear',None),('decline',None),('choose','invented')])
def test_failed_or_noncommittal_semantics_cannot_choose(experience,monkeypatch,decision):
    async def classify(*args, **kwargs):return decision
    monkeypatch.setattr(bean_semantics,'classify',classify)
    _,live=begin(experience)
    speech(ask(experience,live,'想了解一下今天的豆子'))
    assert live.selected_bean is None and live.choosing_bean


def test_semantic_recommendation_requires_confirmation(experience,monkeypatch):
    async def classify(*args, **kwargs):return 'recommend',BEANS[1]['id']
    monkeypatch.setattr(bean_semantics,'classify',classify)
    _,live=begin(experience)
    answer=speech(ask(experience,live,'有没有花香明显一点的？'))
    assert '云南' in answer and live.selected_bean is None
    assert live.bean_proposal==BEANS[1]['id']
    speech(ask(experience,live,'就这支吧'))
    assert live.selected_bean==BEANS[1]


def request_for(live,text):
    payload=json.dumps({'stream':False,'messages':[{'role':'user','content':'<user_speech>'+text+'</user_speech>'}]}).encode()
    async def receive():return {'type':'http.request','body':payload,'more_body':False}
    key=rtc_model.binding(live)['api_key']
    return Request({'type':'http','method':'POST','path':'/','headers':[(b'authorization',('Bearer '+key).encode())]},receive)


@pytest.mark.parametrize('late_action',['newer_turn','page_choice','stop','epoch'])
def test_late_semantic_result_cannot_overwrite_newer_state(experience,monkeypatch,late_action):
    _,live=begin(experience)
    async def run():
        entered=asyncio.Event(); release=asyncio.Event(); calls=0
        async def classify(*args, **kwargs):
            nonlocal calls
            calls+=1
            if calls==1:
                entered.set();await release.wait()
                return 'choose',BEANS[0]['id']
            return 'recommend',BEANS[2]['id']
        monkeypatch.setattr(bean_semantics,'classify',classify)
        first=asyncio.create_task(rtc_model.respond(request_for(live,'帮我做那个香的吧'),live))
        await entered.wait()
        if late_action=='newer_turn':
            await rtc_model.respond(request_for(live,'我想先问问巧克力风味的'),live)
        elif late_action=='page_choice':await live.choose_bean(BEANS[1]['id'])
        elif late_action=='stop':live.active=False
        else:live.epoch+=1
        release.set()
        if late_action in ('stop','epoch'):
            from fastapi import HTTPException
            with pytest.raises(HTTPException):await first
        else:await first
    asyncio.run(run())
    if late_action=='newer_turn':
        assert live.selected_bean is None and live.bean_proposal==BEANS[2]['id']
    elif late_action=='page_choice':assert live.selected_bean==BEANS[1]
    else:assert live.selected_bean is None


def test_duplicate_old_turn_cannot_displace_current_proposal(experience,monkeypatch):
    _,live=begin(experience)
    answers=iter([('recommend',BEANS[0]['id']),('recommend',BEANS[2]['id'])])
    async def classify(*args, **kwargs):return next(answers)
    monkeypatch.setattr(bean_semantics,'classify',classify)
    speech(ask(experience,live,'果味有什么适合的？'))
    speech(ask(experience,live,'巧克力味有什么适合的？'))
    old=speech(ask(experience,live,'果味有什么适合的？'))
    assert '<utterance>\n\n</utterance>' in old
    assert live.bean_proposal==BEANS[2]['id']


def test_diagnostic_has_no_transcript(experience,monkeypatch):
    async def classify(*args, **kwargs):return None
    monkeypatch.setattr(bean_semantics,'classify',classify)
    _,live=begin(experience)
    text='我想先慢慢看看今天的选择'
    speech(ask(experience,live,text))
    diagnostic=(live.logdir/'selection.jsonl').read_text()
    assert text not in diagnostic
    assert 'elapsed_ms' in diagnostic and 'fallback' in diagnostic


def test_streamed_old_recommendation_is_silent_after_new_turn(experience,monkeypatch):
    _,live=begin(experience)
    async def classify(*args, **kwargs):return 'recommend',BEANS[0]['id']
    monkeypatch.setattr(bean_semantics,'classify',classify)
    async def run():
        request=request_for(live,'适合果香的有吗？')
        payload={'stream':True,'messages':[{'role':'user','content':'<user_speech>适合果香的有吗？</user_speech>'}]}
        raw=json.dumps(payload).encode()
        async def receive():return {'type':'http.request','body':raw,'more_body':False}
        request._receive=receive
        response=await rtc_model.respond(request,live)
        await live.begin_bean_turn('new-turn',live.epoch)
        return [part async for part in response.body_iterator]
    assert asyncio.run(run())==[]


def test_dialogue_log_records_transcript_reason_and_actual_reply(experience,monkeypatch):
    async def classify(*args,audit=None, **kwargs):
        audit.update(reason='unresolved_reference',intent='unclear')
        return 'unclear',None
    monkeypatch.setattr(bean_semantics,'classify',classify)
    _,live=begin(experience)
    utterance='我想试试刚才说的那一种'
    result=speech(ask(experience,live,utterance))
    path=live.logdir/'bean-dialogue.jsonl'
    rows=[json.loads(line) for line in path.read_text().splitlines()]
    assert rows[0]['event']=='user_turn' and rows[0]['transcript']==utterance
    answer=rows[-1]
    assert answer['classifier_reason']=='unresolved_reference' and answer['selected'] is False
    assert answer['reason']=='no_confident_choice'
    assert answer['reply'] in result and answer['method']=='semantic'
    assert path.stat().st_mode & 0o777==0o600


def test_persistent_dialogue_log_has_protected_modes_and_no_unknown_fields(experience,monkeypatch,tmp_path):
    directory=tmp_path/'persistent'
    monkeypatch.setenv('COFFEE_BEAN_DIALOGUE_LOG_DIR',str(directory))
    _,live=begin(experience)
    live.log_bean_dialogue('asr_transcript',transcript='选云南',source='rtc',epoch=live.epoch,api_key='do-not-write',raw_payload='do-not-write')
    path=directory/(live.id+'.jsonl')
    record=json.loads(path.read_text())
    assert record['transcript']=='选云南' and record['source']=='rtc'
    assert 'do-not-write' not in path.read_text()
    assert directory.stat().st_mode & 0o777==0o700
    assert path.stat().st_mode & 0o777==0o600


def test_closing_unselected_session_records_end_reason(experience):
    _,live=begin(experience)
    assert experience.client.delete('/api/live/'+live.id).status_code==200
    path=live.logdir/'bean-dialogue.jsonl'
    rows=[json.loads(line) for line in path.read_text().splitlines()]
    assert rows[-1]['event']=='session_ended'
    assert rows[-1]['reason']=='client_stop' and rows[-1]['choosing_bean'] is True


def test_dialogue_write_failure_does_not_break_selection(experience,monkeypatch,tmp_path):
    target=tmp_path/'not-directory';target.write_text('x')
    monkeypatch.setenv('COFFEE_BEAN_DIALOGUE_LOG_DIR',str(target))
    _,live=begin(experience)
    assert '云南' in speech(ask(experience,live,'我选云南'))
    assert live.selected_bean==BEANS[1]


def test_final_asr_log_keeps_full_bounded_transcript(experience):
    _,live=begin(experience)
    text='自然选豆语言' * 100
    live.log_bean_dialogue('asr_transcript',transcript=text,source='rtc',epoch=live.epoch)
    rows=[json.loads(line) for line in (live.logdir/'bean-dialogue.jsonl').read_text().splitlines()]
    assert rows[-1]['transcript']==text
