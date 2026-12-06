"""Proactive callbacks must never inherit the vendor's accumulated context."""
import copy
import json
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from coffee_helper import rtc_model


def fixture(monkeypatch, handler):
    state = {'phase': 'next_pour', 'epoch': 1, 'fresh': True,
             'observation': {'surface': 'low', 'flow': 'no'},
             'workflow': {'progress': {'id': 'p3', 'epoch': 1, 'phase': 'next_pour', 'phase_since': 12., 'fresh': True},
                          'next_action': {'key': 'next_pour', 'instruction': '水位降下来了，可以进行第三轮注水啦。'}}}
    live = SimpleNamespace(id='a'*32, epoch=1, active=True,
                           rtc_observation=SimpleNamespace(read=lambda _: copy.deepcopy(state)))
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://localhost:18900')
    secret = rtc_model.binding(live)['api_key']
    original = httpx.AsyncClient
    monkeypatch.setattr(rtc_model.httpx, 'AsyncClient', lambda **kwargs: original(transport=httpx.MockTransport(handler)))
    app = FastAPI()
    @app.post('/model')
    async def model(request: Request):
        return await rtc_model.respond(request, live)
    snapshot = {'phase': 'next_pour', 'epoch': 1, 'fresh': True, 'progress_id': 'p3', 'phase_since': 12.,
                'observation': {'surface': 'untrusted'}, 'workflow': {'next_action': {'key': 'next_pour'}}}
    return live, state, snapshot, app, {'Authorization': 'Bearer '+secret}


def payload(snapshot):
    content = '<current_time>现在</current_time><platform_message>[已核验的本轮冲煮快照] 快照数据：' + json.dumps(snapshot) + '</platform_message>'
    return {'stream': True, 'messages': [{'role': 'system', 'content': 'old system '*10000},
                                         {'role': 'user', 'content': 'old snapshot '*10000},
                                         {'role': 'user', 'content': content}]}


def test_compact_reminder_uses_current_server_evidence(monkeypatch):
    captured = []
    async def handler(request):
        captured.append(json.loads(request.content))
        return httpx.Response(200, json={'choices': [{'message': {'content': '水位已经降下，开始第三轮注水吧。'}}]})
    live, state, snapshot, app, headers = fixture(monkeypatch, handler)
    with TestClient(app) as client:
        response = client.post('/model', json=payload(snapshot), headers=headers)
    assert response.status_code == 200 and '第三轮' in response.text and '[DONE]' in response.text
    assert len(captured) == 1 and len(json.dumps(captured[0], ensure_ascii=False)) < 2000
    assert [r['role'] for r in captured[0]['messages']] == ['system', 'user']
    assert '"surface": "low"' in captured[0]['messages'][1]['content']
    assert 'untrusted' not in json.dumps(captured[0])
    assert captured[0]['max_tokens'] == 180 and captured[0]['stream'] is False
    assert captured[0]['chat_template_kwargs'] == {'enable_thinking': False}


@pytest.mark.parametrize('change', ['phase', 'epoch', 'phase_since', 'progress_id', 'fresh', 'action', 'workflow'])
def test_stale_or_invalid_reminders_never_call_model(monkeypatch, change):
    async def handler(request):
        pytest.fail('stale reminder reached model')
    live, state, snapshot, app, headers = fixture(monkeypatch, handler)
    if change == 'action':
        snapshot['workflow']['next_action']['key'] = 'first_pour'
    elif change == 'workflow':
        snapshot['workflow'] = []
    else:
        snapshot[change] = None
    with TestClient(app) as client:
        response = client.post('/model', json=payload(snapshot), headers=headers)
    assert response.status_code == 200 and not response.text


@pytest.mark.parametrize('result', ['reject', 'empty', 'preamble', 'timeout'])
def test_model_failure_uses_only_current_instruction(monkeypatch, result):
    async def handler(request):
        if result == 'reject':
            return httpx.Response(400, json={'error': 'input too long'})
        if result == 'timeout':
            raise httpx.ReadTimeout('timeout')
        return httpx.Response(200, json={'choices': [{'message': {'content': '让我检查一下当前状态' if result == 'preamble' else ''}}]})
    live, state, snapshot, app, headers = fixture(monkeypatch, handler)
    with TestClient(app) as client:
        response = client.post('/model', json=payload(snapshot), headers=headers)
    assert state['workflow']['next_action']['instruction'] in response.text
    assert '让我检查' not in response.text


@pytest.mark.parametrize('change', ['phase', 'fresh', 'epoch', 'user_turn', 'instruction'])
def test_async_changed_state_suppresses_reply_and_fallback(monkeypatch, change):
    async def handler(request):
        if change == 'user_turn':
            live._progress_callback_version += 1
        elif change == 'epoch':
            live.epoch += 1
        elif change == 'instruction':
            state['workflow']['next_action']['instruction'] = '先稍等，水位还需要再确认。'
        else:
            state[change] = False
        return httpx.Response(400)
    live, state, snapshot, app, headers = fixture(monkeypatch, handler)
    with TestClient(app) as client:
        response = client.post('/model', json=payload(snapshot), headers=headers)
    assert response.status_code == 200 and not response.text


def test_mixed_real_user_speech_is_not_reminder(monkeypatch):
    async def handler(request):
        return httpx.Response(200)
    live, state, snapshot, app, headers = fixture(monkeypatch, handler)
    messages = payload(snapshot)['messages']
    messages[-1]['content'] += '<user_speech>咖啡怎么保存</user_speech>'
    assert rtc_model.progress_snapshot(messages) == (False, None)
    assert rtc_model.spoken_confirmation.speech(messages) == '咖啡怎么保存'


def test_progress_prefill_does_not_generate_speech(monkeypatch):
    async def handler(request):
        pytest.fail('prefill must not generate a reminder')
    live, state, snapshot, app, headers = fixture(monkeypatch, handler)
    data = payload(snapshot)
    data['max_tokens'] = 1
    with TestClient(app) as client:
        response = client.post('/model', json=data, headers=headers)
    assert response.status_code == 200
    assert state['workflow']['next_action']['instruction'] not in response.text


def test_progress_stream_rechecks_state_before_emitting(monkeypatch):
    import asyncio
    async def handler(request):
        return httpx.Response(200, json={'choices': [{'message': {'content': '继续第三轮注水吧。'}}]})
    live, state, snapshot, app, headers = fixture(monkeypatch, handler)
    async def run():
        response = await rtc_model.progress_reply(live, snapshot, {'stream': True}, lambda: True, lambda *a, **k: None, {})
        state['fresh'] = False
        return [part async for part in response.body_iterator]
    assert asyncio.run(run()) == []


def test_real_user_callback_supersedes_pending_guidance(monkeypatch):
    captured = []
    async def handler(request):
        captured.append(json.loads(request.content))
        return httpx.Response(200, text='data: [DONE]\n\n')
    live, state, snapshot, app, headers = fixture(monkeypatch, handler)
    live._progress_callback_version = 1
    data = payload(snapshot)
    data['messages'][-1]['content'] += '<user_speech>咖啡怎么保存</user_speech>'
    with TestClient(app) as client:
        response = client.post('/model', json=data, headers=headers)
    assert response.status_code == 200
    assert live._progress_callback_version == 2
    assert captured[0]['messages'] == data['messages']


def test_coalesced_platform_rows_use_only_latest_snapshot(monkeypatch):
    captured = []
    async def handler(request):
        captured.append(json.loads(request.content))
        return httpx.Response(200, json={'choices': [{'message': {'content': '可以进行第三轮注水啦。'}}]})
    live, state, snapshot, app, headers = fixture(monkeypatch, handler)
    stale = copy.deepcopy(snapshot)
    stale['progress_id'] = 'old'
    data = payload(snapshot)
    earlier = payload(stale)['messages'][-1]['content'].split('</current_time>', 1)[1]
    data['messages'][-1]['content'] = '<current_time>现在</current_time>' + (earlier+'\n')*100 + data['messages'][-1]['content'].split('</current_time>', 1)[1]
    with TestClient(app) as client:
        response = client.post('/model', json=data, headers=headers)
    assert response.status_code == 200 and '第三轮' in response.text
    assert len(captured) == 1 and len(json.dumps(captured[0], ensure_ascii=False)) < 2000


def test_coalesced_latest_stale_never_reuses_earlier_good_snapshot(monkeypatch):
    async def handler(request):
        pytest.fail('must not reuse an older snapshot')
    live, state, snapshot, app, headers = fixture(monkeypatch, handler)
    data = payload(snapshot)
    stale = copy.deepcopy(snapshot)
    stale['progress_id'] = 'old'
    data['messages'][-1]['content'] += '\n' + payload(stale)['messages'][-1]['content'].split('</current_time>', 1)[1]
    with TestClient(app) as client:
        response = client.post('/model', json=data, headers=headers)
    assert response.status_code == 200 and not response.text


@pytest.mark.parametrize('tail', [
    '<user_speech>等一下</user_speech>',
    '等一下',
    '<unknown>等一下</unknown>',
    '<platform_message>没有闭合',
    '<platform_message><user_speech>等一下</user_speech></platform_message>',
    '<platform_message>新的其它通知</platform_message>',
])
def test_coalesced_rows_reject_mixed_or_unknown_tail(tail):
    data = payload({'progress_id': 'p3'})
    data['messages'][-1]['content'] += '\n<platform_message>之前的通知</platform_message>\n' + tail
    assert rtc_model.progress_snapshot(data['messages']) == (False, None)
