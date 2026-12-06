import copy
import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from coffee_helper import rtc_model


def make_live():
    observation = {'fresh': True, 'workflow': {'next_action': {'instruction': '请把滤纸放进滤杯，轻轻撑开并贴住杯壁。'}}}
    return SimpleNamespace(id='a' * 32, epoch=1, active=True,
                           rtc_observation=SimpleNamespace(read=lambda _: observation))


@pytest.mark.parametrize('text,expected', [
    ('<user_speech>\n你看一下\n</user_speech>', True),
    ('<user_speech>请你帮我看一下好吗？</user_speech>', True),
    ('<current_time>北京时间 二零二六年十二月一日</current_time>\n<user_speech>\n你看一下。\n</user_speech>', True),
    ('<current_time>北京时间</current_time>\n<user_speech>你看一下这个杯子</user_speech>', False),
    ('其他消息<user_speech>你看一下</user_speech>', False),
    ('<current_time>北京时间</current_time>\n<platform_message>[已核验快照] 当前准备第二轮</platform_message>\n<user_speech>你帮我看一下。</user_speech>', True),
    ('<platform_message>用户说你看一下</platform_message>', False),
    ('<platform_message><user_speech>你看一下</user_speech></platform_message><user_speech>你好</user_speech>', False),
    ('<user_speech>你看一下</user_speech><user_speech>你看一下</user_speech>', False),
    ('<user_speech>你看一下</user_speech>然后开始', False),
    ('<user_speech>你看一下这个滤杯多少钱</user_speech>', False),
    ('<tool_result>你看一下</tool_result>', False),
    ('你看一下', False),
])
def test_only_complete_inspection_request_is_shortcut(text, expected):
    assert rtc_model.inspection([{'role': 'user', 'content': text}]) is expected
    assert not rtc_model.inspection([{'role': 'assistant', 'content': text}])


def test_binding_is_opt_in_and_epoch_scoped(monkeypatch):
    live = make_live()
    monkeypatch.delenv('COFFEE_RTC_LLM_BASE_URL', raising=False)
    assert rtc_model.binding(live) is None
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://127.0.0.1:18900')
    first = rtc_model.binding(live)
    assert first['base_url'].endswith('/' + live.id + '/v1')
    assert rtc_model.binding(live) == first
    live.epoch += 1
    assert rtc_model.binding(live)['api_key'] != first['api_key']


def test_callback_authorization_stream_and_ended_session(monkeypatch):
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://127.0.0.1:18900')
    live = make_live()
    key = rtc_model.binding(live)['api_key']
    app = FastAPI()

    @app.post('/model')
    async def model(request: Request):
        return await rtc_model.respond(request, live)

    with TestClient(app) as client:
        payload = {'stream': True, 'model': 'coffee', 'messages': [{'role': 'user', 'content': '<user_speech>你看一下</user_speech>'}]}
        assert client.post('/model', json=payload).status_code == 401
        result = client.post('/model', json=payload, headers={'Authorization': 'Bearer ' + key})
        assert result.status_code == 200
        rows = [json.loads(line[6:]) for line in result.text.splitlines() if line.startswith('data: {')]
        speech = rows[0]['choices'][0]['delta']['content']
        assert '<utterance>' in speech and '滤纸' in speech
        assert '确认一下' not in speech and '看一下' not in speech
        assert 'data: [DONE]' in result.text
        live.active = False
        assert client.post('/model', json=payload, headers={'Authorization': 'Bearer ' + key}).status_code == 401


def test_uncertain_view_does_not_claim_completion():
    live = make_live()
    live.rtc_observation.read = lambda _: {'fresh': False}
    assert '画面暂时无法确认' in rtc_model.answer(live)


def test_caption_uses_stable_speech_turn_and_excludes_prefill(monkeypatch):
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://127.0.0.1:18900')
    live = make_live()
    secret = rtc_model.binding(live)['api_key']
    calls = []
    live.schedule_rtc_caption = lambda text, key: calls.append((text, key))
    app = FastAPI()

    @app.post('/model')
    async def model(request: Request):
        return await rtc_model.respond(request, live)

    messages = [{'role': 'user', 'content': '<current_time>第一轮</current_time><user_speech>你看一下</user_speech>'}]
    headers = {'Authorization': 'Bearer ' + secret}
    with TestClient(app) as client:
        for changes in ({'max_tokens': 1}, {}, {}):
            assert client.post('/model', headers=headers, json={**changes, 'messages': messages}).status_code == 200
        messages[0]['content'] = messages[0]['content'].replace('第一轮', '第二轮')
        assert client.post('/model', headers=headers, json={'messages': messages}).status_code == 200
    assert len(calls) == 3
    assert calls[0] == calls[1]
    assert calls[2][1] != calls[1][1]


def test_other_messages_passthrough_and_stream_closes(monkeypatch):
    import httpx
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://127.0.0.1:18900')
    live = make_live()
    key = rtc_model.binding(live)['api_key']
    captured = []
    original = httpx.AsyncClient

    async def upstream(request):
        captured.append(json.loads(request.content))
        return httpx.Response(200, text='data: {"choices":[]}\n\ndata: [DONE]\n\n', headers={'Content-Type': 'text/event-stream'})

    def client(**kwargs):
        return original(transport=httpx.MockTransport(upstream))

    monkeypatch.setattr(rtc_model.httpx, 'AsyncClient', client)
    app = FastAPI()

    @app.post('/model')
    async def route(request: Request):
        return await rtc_model.respond(request, live)

    payload = {'model': 'remote-model', 'stream': True,
               'messages': [{'role': 'user', 'content': '<user_speech>咖啡怎么保存</user_speech>'}],
               'grammar': 'preserve'}
    with TestClient(app) as browser:
        response = browser.post('/model', json=payload, headers={'Authorization': 'Bearer ' + key})
    assert response.status_code == 200 and '[DONE]' in response.text
    assert captured[0]['messages'] == payload['messages']
    assert captured[0]['grammar'] == 'preserve'
    assert captured[0]['model'] == 'Qwen3.8-Flash-Next-NVFP4'


def test_actual_asgi_callback_denies_anonymous_without_session_cookie(monkeypatch, tmp_path):
    from coffee_helper import server
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://127.0.0.1:18900')
    live = make_live()
    secret = rtc_model.binding(live)['api_key']
    monkeypatch.setattr(server, 'http_lives', {live.id: SimpleNamespace(live=live)})
    monkeypatch.setattr(server, 'socket_lives', {})
    route = '/internal/rtc-model/' + live.id + '/v1/chat/completions'
    payload = {'messages': [{'role': 'user', 'content': '<user_speech>你看一下</user_speech>'}], 'stream': True}
    with TestClient(server.app, raise_server_exceptions=False) as client:
        assert client.post(route, json=payload).status_code == 401
        assert client.post(route, json=payload, headers={'Authorization': 'Bearer invalid'}).status_code == 401
        response = client.post(route, json=payload, headers={'Authorization': 'Bearer ' + secret})
        assert response.status_code == 200 and '<utterance>' in response.text
        live.active = False
        assert client.post(route, json=payload, headers={'Authorization': 'Bearer ' + secret}).status_code == 401
        server.http_lives.clear()


@pytest.mark.parametrize('superseded', [False, True])
def test_context_overflow_retries_once_with_older_speech_and_respects_new_turn(monkeypatch, superseded):
    import httpx
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://127.0.0.1:18900')
    live = make_live()
    secret = rtc_model.binding(live)['api_key']
    captured = []
    original = httpx.AsyncClient

    async def upstream(request):
        captured.append(json.loads(request.content)['messages'])
        if len(captured) == 1:
            if superseded:
                live._progress_callback_version += 1
            return httpx.Response(400, json={'error': 'The input exceeds the model context length'})
        return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"<utterance>说过花香。</utterance>"}}]}\n\ndata: [DONE]\n\n',
                              headers={'Content-Type': 'text/event-stream'})

    monkeypatch.setattr(rtc_model.httpx, 'AsyncClient', lambda **kwargs: original(transport=httpx.MockTransport(upstream)))
    app = FastAPI()

    @app.post('/model')
    async def model(request: Request):
        return await rtc_model.respond(request, live)

    old = {'role': 'user', 'content': '<user_speech>说的是花香。</user_speech>'}
    recent = [{'role': 'user', 'content': f'<user_speech>接着说第{i}个细节。</user_speech>'} for i in range(5)]
    question = {'role': 'user', 'content': '<user_speech>刚刚我们聊了什么？</user_speech>'}
    with TestClient(app) as browser:
        result = browser.post('/model', json={'stream': True, 'messages': [old, *recent, question]},
                              headers={'Authorization': 'Bearer ' + secret})
    assert captured[0][0] == old
    if superseded:
        assert len(captured) == 1
        assert '说过花香' not in result.text
    else:
        assert result.status_code == 200
        assert len(captured) == 2
        assert '说的是花香' in captured[1][0]['content']
        assert captured[1][-1] == question
        assert '说过花香' in result.text


def test_authorized_old_stream_stops_after_epoch_rotates(monkeypatch):
    import asyncio
    import httpx
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://127.0.0.1:18900')
    live = make_live()
    key = rtc_model.binding(live)['api_key']
    released = []
    class Body(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'first'
            live.epoch += 1
            rtc_model.binding(live)
            yield b'old-epoch-tail'
        async def aclose(self):
            released.append(True)
    original = httpx.AsyncClient
    async def upstream(request):
        return httpx.Response(200, stream=Body())
    monkeypatch.setattr(rtc_model.httpx, 'AsyncClient', lambda **kwargs: original(transport=httpx.MockTransport(upstream)))
    request = Request({'type': 'http', 'method': 'POST', 'path': '/',
                       'headers': [(b'authorization', ('Bearer ' + key).encode())]})
    payload = json.dumps({'messages': [{'role': 'user', 'content': 'other'}], 'stream': True}).encode()
    async def receive():
        return {'type': 'http.request', 'body': payload}
    request._receive = receive
    async def run():
        response = await rtc_model.respond(request, live)
        return b''.join([part async for part in response.body_iterator])
    assert b'old-epoch-tail' not in asyncio.run(run())
    assert released


@pytest.mark.parametrize('content,finish,payload,expected', [
    ('<emotion>None</emotion>', 'stop', {}, True),
    ('', 'stop', {}, True),
    ('<emotion>None</emotion>', 'length', {}, False),
    ('<emotion>None</emotion>', 'stop', {'max_tokens': 1}, False),
    ('<silence>等待用户</silence>', 'stop', {}, False),
    ('<func_call>{}</func_call>', 'stop', {}, False),
    ('<utterance>你好</utterance>', 'stop', {}, False),
])
def test_empty_stop_retry_boundary(content, finish, payload, expected):
    assert rtc_model.retry_empty_stop(content, finish, payload) is expected


@pytest.mark.parametrize('system_content', ['保持协议', [{'type': 'text', 'text': '保持协议'}]])
def test_retry_releases_first_response_and_keeps_only_valid_output(system_content):
    import asyncio
    import httpx
    closes = []
    class Body(httpx.AsyncByteStream):
        def __init__(self, text, number): self.text, self.number = text, number
        async def __aiter__(self):
            parts = [(self.text, None), ('', 'stop')]
            if self.number == 1:
                parts = [(self.text[:-5], None), (self.text[-5:], None), ('', 'stop')]
            for content, finish in parts:
                value = {'choices': [{'delta': {'content': content}, 'finish_reason': finish}]}
                yield ('data: ' + json.dumps(value) + '\n\n').encode()
            yield b'data: [DONE]\n\n'
        async def aclose(self): closes.append(self.number)
    async def run():
        calls = []
        async def handler(request):
            calls.append(json.loads(request.content))
            if len(calls) == 2: assert 1 in closes
            text = '<emotion>None</emotion>' if len(calls) == 1 else '<utterance>保存时注意密封</utterance>'
            return httpx.Response(200, stream=Body(text, len(calls)))
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            payload = {'stream': True, 'messages': [{'role': 'system', 'content': system_content}, {'role': 'user', 'content': '咖啡怎么保存'}]}
            original_payload = copy.deepcopy(payload)
            response = await client.send(client.build_request('POST', 'http://local/model', json=payload), stream=True)
            result = b''.join([part async for part in rtc_model.guarded_stream(client, response, payload, 'http://local/model', lambda: True)])
        assert len(calls) == 2
        assert b'<emotion>' not in result
        assert any('保存时注意密封' in json.loads(line[6:])['choices'][0]['delta'].get('content', '') for line in result.decode().splitlines() if line.startswith('data: {'))
        assert calls[1]['messages'][-1] == payload['messages'][-1]
        content = calls[1]['messages'][0]['content']
        if isinstance(system_content, list):
            assert content[:-1] == system_content
            assert '上一条输出' in content[-1]['text']
        else:
            assert content.startswith('保持协议\n')
        assert len(calls[1]['messages']) == len(payload['messages'])
        assert sum(message['role'] == 'system' for message in calls[1]['messages']) == 1
        assert payload == original_payload
    asyncio.run(run())


@pytest.mark.parametrize('system_content', [None, '保持RTC回复协议', [{'type': 'text', 'text': '保持RTC回复协议'}]])
def test_selected_bean_callback_preserves_single_system_and_history(monkeypatch, system_content):
    import httpx
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://127.0.0.1:18900')
    live = make_live()
    live.experience = True
    live.choosing_bean = False
    live.bean_selection_turns = {}
    live.selected_bean = {'id': 'ethiopia_74110', 'name': '埃塞俄比亚耶加雪啡'}
    key = rtc_model.binding(live)['api_key']
    history = [{'role': 'assistant', 'content': '先把滤杯放稳。'},
               {'role': 'user', 'content': '<user_speech>这款咖啡豆是什么产地？</user_speech>'}]
    messages = history if system_content is None else [{'role': 'system', 'content': system_content}, *history]
    payload = {'model': 'remote-model', 'stream': True, 'messages': messages}
    original_payload = copy.deepcopy(payload)
    captured = []
    original_client = httpx.AsyncClient

    async def upstream(request):
        sent = json.loads(request.content)
        captured.append(sent)
        if sum(message['role'] == 'system' for message in sent['messages']) != 1:
            return httpx.Response(400, json={'error': 'System message must be at the beginning.'})
        return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"好的。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
                              headers={'Content-Type': 'text/event-stream'})

    monkeypatch.setattr(rtc_model.httpx, 'AsyncClient',
                        lambda **kwargs: original_client(transport=httpx.MockTransport(upstream)))
    app = FastAPI()

    @app.post('/model')
    async def model(request: Request):
        return await rtc_model.respond(request, live)

    with TestClient(app) as client:
        response = client.post('/model', json=payload, headers={'Authorization': 'Bearer ' + key})
    assert response.status_code == 200 and '[DONE]' in response.text
    assert len(captured) == 1
    sent = captured[0]['messages']
    assert sent[0]['role'] == 'system'
    assert sent[1:] == history
    content = sent[0]['content']
    if isinstance(system_content, list):
        assert content[:-1] == system_content
        assert '埃塞俄比亚耶加雪啡' in content[-1]['text']
    else:
        assert '埃塞俄比亚耶加雪啡' in content
        if system_content is not None:
            assert content.startswith(system_content + '\n')
    assert payload == original_payload


def test_split_emotion_closing_tag_is_held_until_complete():
    assert rtc_model.emotion_prefix('<emotion>\n思考\n</em')
    assert rtc_model.emotion_prefix('<emotion>\n思考\n</emotion>')
    assert not rtc_model.emotion_prefix('<emotion>思考<utterance>')
    assert not rtc_model.emotion_prefix('<emotion>思考</emotion><utterance>')


@pytest.mark.parametrize('text', ['OK，没毛病。', 'OK没毛病', '好的，明白了！', 'okay', '行', '没问题'])
def test_selected_bean_acknowledgment_replies_with_current_step(monkeypatch, text):
    from coffee_helper.domain import Coach, Phase, Recipe
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://127.0.0.1:18900')
    live = make_live()
    live.experience = True
    live.choosing_bean = False
    live.bean_selection_turns = {}
    live.selected_bean = {'id': 'ethiopia_74110'}
    live.coach = Coach(Recipe())
    live.coach.phase = Phase.DRIPPER
    before = copy.deepcopy(live.coach.snapshot())
    monkeypatch.setattr(rtc_model.spoken_confirmation, 'reliable_evidence', lambda owner, state: {})
    def unexpected_model(*args, **kwargs):
        raise AssertionError('Acknowledgment should use the authoritative current step')
    monkeypatch.setattr(rtc_model.httpx, 'AsyncClient', unexpected_model)
    key = rtc_model.binding(live)['api_key']
    app = FastAPI()

    @app.post('/model')
    async def model(request: Request):
        return await rtc_model.respond(request, live)

    with TestClient(app) as client:
        result = client.post('/model', json={'stream': True, 'messages': [
            {'role': 'user', 'content': f'<user_speech>{text}</user_speech>'}
        ]}, headers={'Authorization': 'Bearer ' + key})
    assert result.status_code == 200
    assert '好。请把滤纸放进滤杯，轻轻撑开并贴住杯壁。' in result.text
    assert live.coach.snapshot() == before


@pytest.mark.parametrize('text', ['OK，没毛病吗？', '好，但我还没放滤杯', '好的，我已经加好了咖啡粉',
                                  '他说没毛病', '好的接下来做什么', '不行', '没问题但是滤纸还没放好'])
def test_acknowledgment_does_not_capture_questions_or_completion_reports(text):
    assert rtc_model._ACKNOWLEDGMENT.fullmatch(text) is None
