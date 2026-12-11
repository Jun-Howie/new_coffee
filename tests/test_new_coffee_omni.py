"""Omni .225 endpoint, lip-sync relay, and native brew projection."""
import asyncio
import base64
import json
import time
from types import SimpleNamespace

import pytest

from coffee_helper import rtc_omni, rtc_relay, rtc_voice
from coffee_helper import server
from coffee_helper.domain import Coach, Phase, Recipe
from coffee_helper.omni_brew_workflow import PREPARATION_NODES, WORKFLOW_ID, BrewWorkflow, workflow_definition


def test_omni_endpoint_defaults_and_rejects_unsafe_urls(monkeypatch):
    monkeypatch.delenv('COFFEE_OMNI_URL', raising=False)
    assert rtc_omni.omni_endpoint() == rtc_omni.ENDPOINT == 'wss://api.lizilizi.com/v1/realtime'
    for valid in (
        'ws://36.103.198.225:30235/v1/realtime',
        'wss://example.com/v1/realtime',
        'wss://example.com/omni/v1/realtime',
        'ws://127.0.0.1:30015/v1/realtime',
    ):
        monkeypatch.setenv('COFFEE_OMNI_URL', valid)
        assert rtc_omni.omni_endpoint() == valid
    for invalid in (
        '',
        '   ',
        'ws://example.com/v1/realtime ',
        'ws://example.com/v1/realtime\n',
        'http://example.com/v1/realtime',
        'wss:///v1/realtime',
        'ws://example.com/v1/sessions',
        'ws://example.com/v1/realtime?token=1',
        'ws://example.com/v1/realtime#frag',
        'ws://example.com/v1/realtime/',
        'ws://example.com/v1/realtime/extra',
        'wss://user:secret@example.com/v1/realtime',
        'ws://example.com:99999/v1/realtime',
        'not-a-url',
    ):
        monkeypatch.setenv('COFFEE_OMNI_URL', invalid)
        with pytest.raises(ValueError):
            rtc_omni.omni_endpoint()


def test_omni_headers_are_bearer_or_empty(monkeypatch):
    monkeypatch.delenv('COFFEE_OMNI_TOKEN', raising=False)
    assert rtc_omni.omni_headers() == {}
    monkeypatch.setenv('COFFEE_OMNI_TOKEN', '   ')
    assert rtc_omni.omni_headers() == {}
    monkeypatch.setenv('COFFEE_OMNI_TOKEN', '  omni-secret  ')
    assert rtc_omni.omni_headers() == {'Authorization': 'Bearer omni-secret'}


@pytest.mark.parametrize('value,enabled', [
    (None, True),
    ('1', True),
    ('true', True),
    ('YES', True),
    ('on', True),
    ('', True),
    ('0', False),
    ('false', False),
    ('FALSE', False),
    ('no', False),
    ('off', False),
    (' Off ', False),
])
def test_omni_lip_sync_flag_and_public_config(monkeypatch, value, enabled):
    if value is None:
        monkeypatch.delenv('COFFEE_OMNI_LIP_SYNC', raising=False)
    else:
        monkeypatch.setenv('COFFEE_OMNI_LIP_SYNC', value)
    assert rtc_omni.omni_lip_sync_enabled() is enabled
    monkeypatch.setenv('COFFEE_RTC_PROVIDER', 'omni')
    public = rtc_voice.public_config()
    assert public['provider'] == 'omni'
    assert public['lipSync'] is enabled
    assert public['transport'] == 'websocket'
    monkeypatch.setenv('COFFEE_RTC_PROVIDER', 'off')
    disabled = rtc_voice.public_config() or {}
    assert disabled == {} and 'lipSync' not in disabled


def _live():
    return SimpleNamespace(omni_stage=False, omni_video=False, choosing_bean=False, epoch=1)


def test_configuration_requests_lip_sync_only_when_upstream_and_flag_agree(monkeypatch):
    live = _live()
    monkeypatch.delenv('COFFEE_OMNI_LIP_SYNC', raising=False)
    assert 'lip_sync' not in rtc_omni.configuration(live)['session']
    enabled = rtc_omni.configuration(live, capabilities={'lip_sync': True})['session']
    assert enabled['lip_sync'] is True
    refused = rtc_omni.configuration(live, capabilities={'lip_sync': False})['session']
    assert 'lip_sync' not in refused
    assert 'lip_sync' not in rtc_omni.configuration(live, capabilities={'other': True})['session']
    assert 'lip_sync' not in rtc_omni.configuration(live, capabilities='yes')['session']
    monkeypatch.setenv('COFFEE_OMNI_LIP_SYNC', '0')
    assert 'lip_sync' not in rtc_omni.configuration(live, capabilities={'lip_sync': True})['session']


def test_guidance_gate_blocks_lip_frames_for_a_blocked_response():
    gate = rtc_omni.GuidanceGate()
    live = SimpleNamespace(choosing_bean=False)
    gate.blocked.add('resp-blocked')
    for kind in ('response.lip.delta', 'response.lip.failed', 'response.utterance',
                 'response.audio.delta', 'response.audio.done'):
        assert gate.allow(live, {'type': kind, 'response_id': 'resp-blocked', 'text': 'x'}) is False
    assert gate.allow(live, {'type': 'response.lip.delta', 'response_id': 'resp-open'}) is True
    assert gate.allow(live, {'type': 'response.lip.failed', 'response_id': 'resp-open'}) is True


def test_playback_interruption_ignores_lip_frames_and_retires_cleared_ids():
    interruptions = rtc_omni.PlaybackInterruption()
    interruptions.observe({'type': 'session.created', 'epoch': 3})
    interruptions.observe({'type': 'response.created', 'epoch': 3, 'response_id': 'resp-live'})
    interruptions.observe({'type': 'response.lip.delta', 'epoch': 3, 'response_id': 'resp-live'})
    interruptions.observe({'type': 'response.lip.failed', 'epoch': 3, 'response_id': 'resp-live'})
    assert interruptions.current == 'resp-live'
    assert 'resp-live' not in interruptions.retired
    interruptions.observe({'type': 'playback.clear', 'epoch': 3, 'response_id': 'resp-live'})
    assert interruptions.current is None
    assert 'resp-live' in interruptions.retired


class _ScriptedSocket:
    def __init__(self, messages):
        self.messages = list(messages)
        self.sent = []

    async def send(self, raw):
        self.sent.append(json.loads(raw))

    def __aiter__(self):
        return self

    async def __anext__(self):
        if not self.messages:
            raise StopAsyncIteration
        return self.messages.pop(0)


class _ScriptedConnect:
    def __init__(self, socket):
        self.socket = socket

    async def __aenter__(self):
        return self.socket

    async def __aexit__(self, exc_type, exc, tb):
        return False


def test_warm_prefix_uses_configured_endpoint_headers_and_capabilities(monkeypatch):
    socket = _ScriptedSocket([
        json.dumps({'type': 'session.created', 'epoch': 1, 'capabilities': {'lip_sync': True}}),
        json.dumps({'type': 'session.updated'}),
        json.dumps({'type': 'session.ready', 'epoch': 1}),
        json.dumps({'type': 'response.audio.delta', 'epoch': 1,
                    'response_id': 'workflow-warmup', 'audio': 'AA=='}),
    ])
    seen = {}

    def connect(endpoint, **kwargs):
        seen['endpoint'] = endpoint
        seen['kwargs'] = kwargs
        return _ScriptedConnect(socket)

    monkeypatch.setattr(rtc_omni, 'connect', connect)
    monkeypatch.setenv('COFFEE_OMNI_URL', 'ws://36.103.198.225:30235/v1/realtime')
    monkeypatch.setenv('COFFEE_OMNI_TOKEN', 'warm-token')
    monkeypatch.delenv('COFFEE_OMNI_LIP_SYNC', raising=False)
    assert asyncio.run(rtc_omni.warm_prefix(
        'ws://36.103.198.225:30235/v1/realtime')) is True
    assert seen['endpoint'] == 'ws://36.103.198.225:30235/v1/realtime'
    assert seen['kwargs']['max_size'] == 3 * 1024 * 1024
    assert seen['kwargs']['additional_headers'] == {'Authorization': 'Bearer warm-token'}
    assert socket.sent[0]['session']['lip_sync'] is True
    assert len(socket.sent[0]['session']['workflows']) == 2
    assert socket.sent[0]['session']['workflows'][1]['id'] == 'coffee-live-guide'
    assert socket.sent[2]['type'] == 'input_audio_buffer.append'
    assert socket.sent[3]['type'] == 'workflow.start'
    monkeypatch.setenv('COFFEE_OMNI_URL', 'not a url')
    explicit = _ScriptedSocket([
        json.dumps({'type': 'session.created', 'epoch': 1}),
        json.dumps({'type': 'error'}),
    ])

    def connect_explicit(endpoint, **kwargs):
        seen['explicit'] = endpoint
        return _ScriptedConnect(explicit)

    monkeypatch.setattr(rtc_omni, 'connect', connect_explicit)
    assert asyncio.run(rtc_omni.warm_prefix('ws://omni.test/v1/realtime')) is False
    assert seen['explicit'] == 'ws://omni.test/v1/realtime'
    assert 'lip_sync' not in explicit.sent[0]['session']


def test_two_pour_stage_configuration_stays_within_startup_payload_budget():
    live = SimpleNamespace(omni_video=True, omni_stage=True, choosing_bean=True,
                           selected_bean=None, coach=Coach(Recipe(pours=2, bloom_seconds=30)))
    payload = json.dumps(rtc_omni.configuration(live), ensure_ascii=False).encode()
    workflows = rtc_omni.configuration(live)['session']['workflows']
    assert len(workflows) == 2
    assert len(payload) < 70_000


def _projection_live():
    now = [10.]
    updates = []
    live = SimpleNamespace(id='cup', epoch=1, active=True, choosing_bean=True,
                           selected_bean=None, coach=Coach(Recipe(pours=2, bloom_seconds=20)))

    async def send(message):
        return None

    async def apply(state):
        updates.append(state)

    live.apply_omni_visual_state = apply
    return live, BrewWorkflow(live, send, clock=lambda: now[0]), updates


def test_brew_workflow_projects_every_step_through_done():
    live, flow, updates = _projection_live()
    sent = []

    async def send(message):
        sent.append(message)

    flow.send = send

    async def run():
        await flow.observe({'type': 'session.ready'})
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        await flow.tick(greeting_done=True)
        request = sent[-1]['request_id']
        await flow.observe({'type': 'workflow.result', 'request_id': request,
                            'result': {'workflow_id': WORKFLOW_ID, 'run_id': 'native-run', 'state': 'running'}})
        assert updates[-1]['phase'] == 'dripper'
        assert updates[-1]['node'] == 'setup'
        assert updates[-1]['status'] == 'pending'
        steps = [
            ('setup', 'running', 'dripper', 0, None),
            ('setup', 'completed', 'paper', 0, None),
            ('paper', 'running', 'paper', 0, None),
            ('paper', 'completed', 'rinse', 0, None),
            ('rinse', 'running', 'rinse', 0, None),
            ('rinse', 'completed', 'discard_rinse', 0, None),
            ('discard', 'running', 'discard_rinse', 0, None),
            ('discard', 'completed', 'grounds', 0, None),
            ('grounds', 'running', 'grounds', 0, None),
            ('grounds', 'completed', 'first_pour', 0, None),
            ('start_pour_1', 'running', 'first_pour', 0, 1),
            ('start_pour_1', 'completed', 'pouring', 0, 1),
            ('pour_1', 'running', 'pouring', 0, 1),
            ('pour_1', 'completed', 'wait', 1, 1),
            ('bloom', 'running', 'wait', 1, 1),
            ('bloom', 'completed', 'next_pour', 1, 1),
            ('start_pour_2', 'running', 'next_pour', 1, 2),
            ('start_pour_2', 'completed', 'pouring', 1, 2),
            ('pour_2', 'running', 'pouring', 1, 2),
            ('pour_2', 'completed', 'drawdown', 2, 2),
            ('finish', 'running', 'drawdown', 2, 2),
            ('finish', 'completed', 'done', 2, 2),
        ]
        for index, (name, status, phase, pours, round_number) in enumerate(steps, start=1):
            before = len(updates)
            await flow.observe({
                'type': 'workflow.node', 'workflow_id': WORKFLOW_ID, 'run_id': 'native-run',
                'node': name, 'status': status, 'seq': index, 'time_ms': index * 1000,
            })
            assert len(updates) == before + 1, (name, status, updates[-1])
            projected = updates[-1]
            assert projected['node'] == name
            assert projected['status'] == status
            assert projected['phase'] == phase
            assert projected['pours'] == pours
            assert projected['round'] == round_number
            if phase == 'wait':
                assert projected['remaining'] == 20
            else:
                assert 'remaining' not in projected
        assert [item[0] for item in steps][0::2] == [
            'setup', 'paper', 'rinse', 'discard', 'grounds', 'start_pour_1', 'pour_1',
            'bloom', 'start_pour_2', 'pour_2', 'finish',
        ]
        assert updates[-1]['phase'] == 'done'

    asyncio.run(run())


class _Browser:
    def __init__(self, token):
        self.query_params = _Params(token)
        self.headers = {'origin': 'https://localhost'}
        self.url = 'wss://localhost/api/live/cup/rtc/omni'
        self.scope = {}
        self.accepted = False
        self.sent = []
        self.close_code = None
        self._incoming = asyncio.Queue()

    async def accept(self):
        self.accepted = True

    async def receive(self):
        return await self._incoming.get()

    async def send_text(self, raw):
        self.sent.append(json.loads(raw))

    async def close(self, code=1000):
        self.close_code = code


class _Params:
    def __init__(self, token):
        self._items = [('token', token)]

    def multi_items(self):
        return list(self._items)


_UPSTREAM_CLOSED = object()


class _InProcessRelaySocket:
    def __init__(self):
        self.to_service = asyncio.Queue()
        self.from_service = asyncio.Queue()
        self.close_code = None

    async def send(self, value):
        await self.to_service.put(value)

    def __aiter__(self):
        return self

    async def __anext__(self):
        value = await self.from_service.get()
        if value is _UPSTREAM_CLOSED:
            raise StopAsyncIteration
        if isinstance(value, BaseException):
            raise value
        return value


class _InProcessServiceSocket:
    def __init__(self, relay, headers):
        self.relay = relay
        self.request = SimpleNamespace(headers=headers)

    async def send(self, value):
        await self.relay.from_service.put(value)

    async def recv(self):
        return await self.relay.to_service.get()

    async def close(self, code=1000):
        self.relay.close_code = code
        await self.relay.from_service.put(_UPSTREAM_CLOSED)


class _InProcessUpstream:
    def __init__(self, handler, headers):
        self.relay = _InProcessRelaySocket()
        self.service = _InProcessServiceSocket(self.relay, headers)
        self.handler = handler
        self.task = None

    async def __aenter__(self):
        async def run_handler():
            try:
                await self.handler(self.service)
            except BaseException as error:
                await self.relay.from_service.put(error)
                raise

        self.task = asyncio.create_task(run_handler())
        return self.relay

    async def __aexit__(self, *_args):
        if self.task is not None:
            if not self.task.done():
                self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        return False


def _install_in_process_upstream(monkeypatch, handler):
    def connect(_endpoint, **kwargs):
        return _InProcessUpstream(handler, kwargs.get('additional_headers') or {})

    monkeypatch.setattr(rtc_omni, 'connect', connect)


def test_serve_starts_greeting_on_session_updated_before_audio_and_only_once(monkeypatch):
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'upstream-secret', 'expires_at': int(time.time()) + 60},
        'https://localhost', 1, 'omni')
    browser = _Browser(issued['client_secret']['value'])
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=True, selected_bean=None,
        omni_stage=False, omni_video=False, rtc_relay=relay)
    live.log = lambda *_args: None

    async def send(_value):
        return None

    live.send = send
    seen = {}

    async def handler(connection):
        await connection.send(json.dumps({'type': 'session.created', 'epoch': 4}))
        seen['update'] = json.loads(await connection.recv())
        await connection.send(json.dumps({'type': 'session.updated', 'epoch': 4}))
        seen['greeting'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        await connection.send(json.dumps({'type': 'session.ready', 'epoch': 4}))
        for _ in range(100):
            if any(item.get('type') == 'session.ready' for item in browser.sent):
                break
            await asyncio.sleep(0)
        await browser._incoming.put({'type': 'websocket.receive', 'text': json.dumps({
            'type': 'input_audio_buffer.append', 'start_sample': 0,
            'audio': 'AAAAAA==', 'playback_reference': 'AAAAAA==',
        })})
        seen['audio'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        try:
            seen['duplicate'] = json.loads(await asyncio.wait_for(connection.recv(), .05))
        except asyncio.TimeoutError:
            seen['duplicate'] = None
        await connection.close()

    async def run():
        _install_in_process_upstream(monkeypatch, handler)
        await asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5)

    asyncio.run(run())
    assert seen['update']['type'] == 'session.update'
    assert seen['greeting'] == {
        'type': 'workflow.start', 'workflow_id': 'coffee-greeting',
        'request_id': 'coffee-greeting-cup-1',
    }
    assert seen['audio']['type'] == 'input_audio_buffer.append'
    assert seen['duplicate'] is None


def test_selecting_video_session_uses_placeholder_then_first_live_camera_frame(monkeypatch):
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'upstream-secret', 'expires_at': int(time.time()) + 60},
        'https://localhost', 1, 'omni')
    browser = _Browser(issued['client_secret']['value'])
    logs = []
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=True, selected_bean=None,
        omni_stage=False, omni_video=True, rtc_relay=relay)
    live.log = lambda file, value: logs.append((file, value))

    async def send(_value):
        return None

    live.send = send
    seen = {}
    camera_jpeg = base64.b64encode(rtc_omni._warmup_jpeg()).decode()

    async def wait_browser(kind):
        for _ in range(1000):
            if any(item.get('type') == kind for item in browser.sent):
                return
            await asyncio.sleep(0)
        raise AssertionError(f'browser did not receive {kind}')

    async def handler(connection):
        await connection.send(json.dumps({'type': 'session.created', 'epoch': 4}))
        seen['update'] = json.loads(await connection.recv())
        await connection.send(json.dumps({'type': 'session.updated', 'epoch': 4}))
        seen['placeholder'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        seen['greeting'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        await wait_browser('session.updated')
        await browser._incoming.put({'type': 'websocket.receive', 'text': json.dumps({
            'type': 'input_video_frame.append', 'capture_us': 0, 'jpeg': camera_jpeg,
        })})
        try:
            seen['duplicate'] = json.loads(await asyncio.wait_for(connection.recv(), .05))
        except asyncio.TimeoutError:
            seen['duplicate'] = None
        await connection.send(json.dumps({'type': 'session.ready', 'epoch': 4}))
        await wait_browser('session.ready')
        await browser._incoming.put({'type': 'websocket.receive', 'text': json.dumps({
            'type': 'input_video_frame.append', 'capture_us': 1, 'jpeg': camera_jpeg,
        })})
        await browser._incoming.put({'type': 'websocket.receive', 'text': json.dumps({
            'type': 'input_audio_buffer.append', 'start_sample': 0,
            'audio': 'AAAAAA==', 'playback_reference': 'AAAAAA==',
        })})
        seen['live_frame'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        seen['audio'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        await connection.close()

    async def run():
        _install_in_process_upstream(monkeypatch, handler)
        await asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5)

    asyncio.run(run())
    assert seen['update']['session']['video_enabled'] is True
    assert seen['placeholder']['type'] == 'input_video_frame.append'
    assert seen['placeholder']['capture_us'] == 0
    rtc_omni.validate_jpeg(base64.b64decode(seen['placeholder']['jpeg']))
    assert seen['greeting']['type'] == 'workflow.start'
    assert seen['duplicate'] is None
    assert seen['live_frame']['type'] == 'input_video_frame.append'
    assert seen['live_frame']['capture_us'] == 1
    assert seen['live_frame']['jpeg'] == camera_jpeg
    assert seen['audio']['type'] == 'input_audio_buffer.append'
    event_types = [value.get('type') for file, value in logs if file == 'omni-events.jsonl']
    assert 'coffee.camera.placeholder_forwarded' in event_types
    assert 'coffee.camera.browser_bootstrap_dropped' in event_types


def test_preselected_video_session_keeps_the_real_browser_bootstrap(monkeypatch):
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'upstream-secret', 'expires_at': int(time.time()) + 60},
        'https://localhost', 1, 'omni')
    browser = _Browser(issued['client_secret']['value'])
    logs = []
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=False,
        selected_bean={'id': 'ethiopia_bensa_natural_74158'}, omni_stage=False,
        omni_video=True, rtc_relay=relay)
    live.log = lambda file, value: logs.append((file, value))

    async def send(_value):
        return None

    live.send = send
    seen = {}
    camera_jpeg = base64.b64encode(rtc_omni._warmup_jpeg()).decode()

    async def handler(connection):
        await connection.send(json.dumps({'type': 'session.created', 'epoch': 4}))
        seen['update'] = json.loads(await connection.recv())
        await connection.send(json.dumps({'type': 'session.updated', 'epoch': 4}))
        for _ in range(1000):
            if any(item.get('type') == 'session.updated' for item in browser.sent):
                break
            await asyncio.sleep(0)
        await browser._incoming.put({'type': 'websocket.receive', 'text': json.dumps({
            'type': 'input_video_frame.append', 'capture_us': 0, 'jpeg': camera_jpeg,
        })})
        seen['bootstrap'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        await connection.send(json.dumps({'type': 'session.ready', 'epoch': 4}))
        await connection.close()

    async def run():
        _install_in_process_upstream(monkeypatch, handler)
        await asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5)

    asyncio.run(run())
    assert seen['update']['session']['video_enabled'] is True
    assert seen['bootstrap'] == {
        'type': 'input_video_frame.append', 'capture_us': 0, 'jpeg': camera_jpeg,
    }
    assert not any(value.get('type') == 'coffee.camera.placeholder_forwarded'
                   for file, value in logs if file == 'omni-events.jsonl')


def test_serve_forwards_lip_sync_and_drops_retired_visemes(monkeypatch):
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'upstream-secret', 'expires_at': int(time.time()) + 60},
        'https://localhost', 1, 'omni')
    browser = _Browser(issued['client_secret']['value'])
    logs = []
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=False,
        selected_bean={'id': 'ethiopia_bensa_washed_74158'},
        omni_stage=False, omni_video=False, rtc_relay=relay)
    live.log = lambda file, value: logs.append((file, value))

    async def send(value):
        logs.append(('browser-notice', value))

    live.send = send
    seen = {}

    async def handler(connection):
        seen['authorization'] = connection.request.headers.get('Authorization')
        await connection.send(json.dumps({
            'type': 'session.created', 'epoch': 4,
            'capabilities': {'lip_sync': True},
        }))
        seen['update'] = json.loads(await connection.recv())
        await connection.send(json.dumps({'type': 'session.updated', 'epoch': 4}))
        await connection.send(json.dumps({'type': 'session.ready', 'epoch': 4}))
        await connection.send(json.dumps({
            'type': 'response.lip.delta', 'epoch': 4, 'response_id': 'resp-live', 'viseme': 'AA',
        }))
        await connection.send(json.dumps({
            'type': 'response.lip.failed', 'epoch': 4, 'response_id': 'resp-live', 'reason': 'tracker_reset',
        }))
        await connection.send(json.dumps({
            'type': 'response.audio.delta', 'epoch': 4, 'response_id': 'resp-live', 'delta': 'AAAA',
        }))
        await connection.send(json.dumps({
            'type': 'playback.clear', 'epoch': 4, 'response_ids': ['resp-live'],
        }))
        await connection.send(json.dumps({
            'type': 'response.lip.delta', 'epoch': 4, 'response_id': 'resp-live', 'viseme': 'retired',
        }))
        await connection.send(json.dumps({
            'type': 'response.lip.failed', 'epoch': 4, 'response_id': 'resp-live', 'reason': 'after_retire',
        }))
        await connection.send(json.dumps({
            'type': 'response.lip.delta', 'epoch': 4, 'response_id': 'resp-next', 'viseme': 'E',
        }))
        await connection.send(json.dumps({
            'type': 'response.audio.delta', 'epoch': 4, 'response_id': 'resp-next', 'delta': 'BBBB',
        }))
        await connection.close()

    async def run():
        _install_in_process_upstream(monkeypatch, handler)
        monkeypatch.setenv('COFFEE_OMNI_TOKEN', 'omni-secret')
        monkeypatch.setenv('COFFEE_OMNI_LIP_SYNC', '1')
        await asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5)

    asyncio.run(run())
    assert browser.accepted is True
    assert browser.close_code == 1000
    assert seen['authorization'] == 'Bearer omni-secret'
    assert seen['update']['type'] == 'session.update'
    assert seen['update']['session']['lip_sync'] is True
    forwarded = [(item.get('type'), item.get('response_id'), item.get('viseme'), item.get('reason'), item.get('delta'))
                 for item in browser.sent]
    assert ('response.lip.delta', 'resp-live', 'AA', None, None) in forwarded
    assert ('response.lip.failed', 'resp-live', None, 'tracker_reset', None) in forwarded
    assert ('response.audio.delta', 'resp-live', None, None, 'AAAA') in forwarded
    assert ('response.lip.delta', 'resp-live', 'retired', None, None) not in forwarded
    assert ('response.lip.failed', 'resp-live', None, 'after_retire', None) not in forwarded
    assert ('response.lip.delta', 'resp-next', 'E', None, None) in forwarded
    assert ('response.audio.delta', 'resp-next', None, None, 'BBBB') in forwarded
    lip_failures = [value for file, value in logs
                    if file == 'omni-events.jsonl' and value.get('type') == 'response.lip.failed']
    assert [item.get('reason') for item in lip_failures] == ['tracker_reset', 'after_retire']
    assert not any(value.get('type') == 'notice' for _, value in logs if isinstance(value, dict))


def test_l1_thresholds_confirm_window_and_strict_discard_order():
    definition = workflow_definition(3, 20)
    assert definition['confirm_ms'] == 1000
    assert definition['observations']['grounds_present']['min_confidence'] == .80
    assert definition['observations']['paper_seated']['min_confidence'] > .757
    assert definition['observations']['rinsing']['min_confidence'] == .52
    assert definition['observations']['paper_wet']['min_confidence'] == .58
    assert definition['observations']['rinse_discarded']['min_confidence'] > .554
    assert definition['bindings']['discard']['complete'] == {'seen': 'rinse_discarded'}
    assert definition['bindings']['grounds']['ready'] == {'done': 'discard'}
    assert definition['bindings']['grounds']['enter'] == {'all': [
        {'done': 'discard'}, {'seen': 'grounds_present'}]}
    assert PREPARATION_NODES['dripper'] == 'setup'


def test_coach_rewind_preparation_records_phase_and_resets_the_open_step():
    coach = Coach()
    coach.phase = Phase.FIRST
    coach.clock = 6.5
    coach.phase_since = 1
    coach.powder_added = True
    coach.voice_confirmation = {'action': 'grounds_added', 'source': 'user'}
    coach.pending_actions.update({'paper_checked', 'next_ready'})
    coach.quality_confirmed = coach.disposal_confirmed = coach.dripper_returned = True
    assert coach.rewind_preparation('rinse')
    assert coach.phase is Phase.RINSE
    assert coach.phase_since == 6.5
    assert coach.voice_confirmation is None
    assert coach.powder_added is False
    assert coach.quality_confirmed is False and coach.disposal_confirmed is False
    assert 'paper_checked' in coach.pending_actions
    assert 'next_ready' not in coach.pending_actions
    assert coach.events[-1].payload == {'previous': 'first_pour', 'reason': 'user_rollback'}
    assert coach.rewind_preparation('first_pour') is False
    assert coach.rewind_preparation('dripper')
    assert coach.phase is Phase.DRIPPER
    assert 'paper_checked' not in coach.pending_actions
    blocked = Coach()
    blocked.phase = Phase.FIRST
    blocked.pour_count = 1
    assert blocked.rewind_preparation('grounds') is False
    assert blocked.phase is Phase.FIRST and blocked.events == []


def _rollback_live(phase=Phase.FIRST):
    published = []
    logs = []
    coach = Coach()
    coach.phase = phase
    coach.clock = 4
    coach.powder_added = phase is Phase.FIRST
    live = type('Live', (), {})()
    live.active = True
    live.choosing_bean = False
    live.epoch = 1
    live.coach = coach
    live.bean_selection_lock = asyncio.Lock()
    live.omni_preparation_override = None
    live.omni_visual = {'proof': {'facts': {}}}
    live.selected_bean = {'id': 'ethiopia_bensa_natural_74158', 'name': '杏子红茶'}
    live.log = lambda file, value: logs.append((file, value))
    live.log_voice_session = lambda *args, **kwargs: logs.append(('voice', args, kwargs))

    async def publish():
        published.append(coach.phase.value)

    live.publish = publish
    live.published = published
    live.logs = logs
    return live


def _rollback_call(text, evidence, target, revision=7):
    return {'type': 'response.tool.call', 'name': rtc_omni.ROLLBACK_TOOL_NAME,
            'epoch': 1, 'configuration_revision': 1, 'input_revision': revision,
            'response_id': 'rollback',
            'arguments': {'target_phase': target, 'transcript': text, 'evidence': evidence}}


def test_rollback_brew_step_accepts_a_real_not_yet_and_rejects_a_hypothetical():
    live = _rollback_live()
    text = '我还没加咖啡粉呢'
    live._omni_latest_input = {'text': text, 'key': (1, 1, 7), 'epoch': 1,
                               'turn': 'omni:grounds', 'connection': None}

    async def rollback(target_phase, *, turn_id, transcript, evidence):
        return await server.Live.rollback_brew_step(
            live, target_phase, turn_id=turn_id, transcript=transcript, evidence=evidence)

    live.rollback_brew_step = rollback

    async def run():
        result = await rtc_omni.rollback_from_tool(live, _rollback_call(text, '还没加咖啡粉', 'grounds'))
        assert result['accepted'] is True
        assert result['reason'] == 'rolled_back'
        assert result['phase'] == 'grounds'
        assert result['terminal'] is True
        assert '咖啡粉' in result['instruction']
        assert live.coach.phase is Phase.GROUNDS
        assert live.omni_preparation_override == 'grounds'
        assert live.omni_visual is None
        assert live.published == ['grounds']
        assert live.logs[0][0] == 'rollback.jsonl'
        assert live.logs[0][1]['reason'] == 'rolled_back'
        assert live.coach.events[-1].payload['reason'] == 'user_rollback'
        repeat = await rtc_omni.rollback_from_tool(live, _rollback_call(text, '还没加咖啡粉', 'grounds'))
        assert repeat == result
        assert len(live.coach.events) == 1
        fast = '你跳太快了'
        live._omni_latest_input = {'text': fast, 'key': (1, 1, 8), 'epoch': 1,
                                   'turn': 'omni:fast', 'connection': None}
        live.coach.phase = Phase.FIRST
        live.coach.powder_added = True
        jumped = await rtc_omni.GuidanceGate().dispatch_tool(
            live, _rollback_call(fast, '跳太快', 'grounds', revision=8), connection=None)
        assert jumped['accepted'] is True and jumped['terminal'] is True
        assert jumped['phase'] == 'grounds'
        assert live.coach.phase is Phase.GROUNDS
        hypothetical = '如果我还没加咖啡粉'
        live._omni_latest_input = {'text': hypothetical, 'key': (1, 1, 9), 'epoch': 1,
                                   'turn': 'omni:if', 'connection': None}
        phase = live.coach.phase
        rejected = await rtc_omni.rollback_from_tool(
            live, _rollback_call(hypothetical, '还没加咖啡粉', 'grounds', revision=9))
        assert rejected['accepted'] is False
        assert rejected['reason'] == 'unsupported_evidence'
        assert rejected['phase'] == phase.value
        assert live.coach.phase is phase
        quoted = '“我还没加咖啡粉呢”'
        live._omni_latest_input = {'text': quoted, 'key': (1, 1, 10), 'epoch': 1,
                                   'turn': 'omni:quote', 'connection': None}
        quoted_result = await rtc_omni.rollback_from_tool(
            live, _rollback_call(quoted, '还没加咖啡粉', 'paper', revision=10))
        assert quoted_result['accepted'] is False and quoted_result['phase'] == 'grounds'
        later = _rollback_live(Phase.POURING)
        later.coach.pour_count = 1
        later._omni_latest_input = {'text': text, 'key': (1, 1, 7), 'epoch': 1,
                                    'turn': 'omni:pouring', 'connection': None}
        later.rollback_brew_step = lambda target_phase, *, turn_id, transcript, evidence: server.Live.rollback_brew_step(
            later, target_phase, turn_id=turn_id, transcript=transcript, evidence=evidence)
        blocked = await rtc_omni.rollback_from_tool(later, _rollback_call(text, '还没加', 'grounds'))
        assert blocked['accepted'] is False and blocked['reason'] == 'step_not_applicable'
        assert blocked['phase'] == 'pouring'
        assert later.coach.phase is Phase.POURING
        assert later.omni_preparation_override is None
    asyncio.run(run())


def test_brew_workflow_switches_back_to_grounds_after_visual_progress():
    sent, updates = [], []
    live = type('Live', (), {'id': 'cup', 'epoch': 1, 'active': True, 'choosing_bean': True,
                             'selected_bean': None, 'coach': Coach(Recipe(pours=3, bloom_seconds=20))})()

    async def send(message):
        sent.append(message)

    async def apply(state):
        updates.append(state)

    live.apply_omni_visual_state = apply
    flow = BrewWorkflow(live, send)

    async def run():
        await flow.observe({'type': 'session.ready'})
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        await flow.tick(greeting_done=True)
        request = sent[-1]['request_id']
        await flow.observe({'type': 'workflow.result', 'request_id': request,
                            'result': {'workflow_id': WORKFLOW_ID, 'run_id': 'native-run', 'state': 'running'}})
        for seq, name in enumerate(('setup', 'paper', 'rinse', 'discard', 'grounds'), 1):
            await flow.observe({'type': 'workflow.node', 'workflow_id': WORKFLOW_ID, 'run_id': 'native-run',
                                'node': name, 'status': 'completed', 'seq': seq, 'time_ms': seq * 1000})
        assert updates[-1]['phase'] == 'first_pour'
        assert flow.initial_phase == 'dripper' and flow.nodes
        live.coach.phase = Phase.FIRST
        live.omni_preparation_override = 'grounds'
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.cancel'
        assert flow.definition['id'] == WORKFLOW_ID + '-grounds'
        assert flow.initial_phase == 'grounds'
        assert live.omni_preparation_override is None
        assert not flow.nodes
        live.omni_preparation_override = 'dripper'
        live.coach.phase = Phase.GROUNDS
        await flow.tick(greeting_done=True)
        assert flow.definition['id'] == WORKFLOW_ID
        assert flow.definition['flow']['initial_node'] == 'setup'
        assert flow.initial_phase == 'dripper'
    asyncio.run(run())


def test_prompt_tells_xiaoxiong_to_roll_back_when_a_step_was_skipped():
    brewing = type('Live', (), {'choosing_bean': False, 'omni_stage': False, 'omni_video': False,
                                'epoch': 1, 'selected_bean': None, 'coach': Coach()})()
    choosing = type('Live', (), {'choosing_bean': True, 'omni_stage': False, 'omni_video': False,
                                 'epoch': 1, 'selected_bean': None, 'coach': Coach()})()
    brewing_names = [tool['function']['name'] for tool in rtc_omni.session_tools(brewing)]
    choosing_names = [tool['function']['name'] for tool in rtc_omni.session_tools(choosing)]
    assert 'rollback_brew_step' in brewing_names
    assert brewing_names[-1] == 'demonstrate_brew_step'
    assert 'rollback_brew_step' not in choosing_names
    prompt = rtc_omni.configuration(brewing)['session']['system_prompt']
    assert 'rollback_brew_step' in prompt
    assert '我还没加咖啡粉呢' in prompt
    assert '你跳太快了' in prompt


def test_retryable_platform_handshake_accepts_documented_pre_exchange_503_codes():
    from websockets.datastructures import Headers
    from websockets.exceptions import InvalidStatus
    from websockets.http11 import Response

    def failure(status, code):
        body = json.dumps({'error': {'code': code}}).encode()
        return InvalidStatus(Response(status, 'failure', Headers(), body))

    for code in (
        'no_capacity', 'no_instance', 'seat_reservation_unavailable',
        'gateway_unavailable',
    ):
        assert rtc_omni._retryable_platform_handshake(failure(503, code))
    assert not rtc_omni._retryable_platform_handshake(failure(503, 'dependency_unavailable'))
    assert not rtc_omni._retryable_platform_handshake(failure(440, 'no_capacity'))


def test_platform_close_code_maps_documented_lifecycle_notices():
    for code in (4000, 4500, 1009, 1000, 4401, 4005, 1001, 1013):
        assert rtc_omni._platform_close_code(code) == code
    assert rtc_omni._platform_close_code(1006, 'authentication_unavailable') == 4500
    assert rtc_omni._platform_close_code(1006, 'session_terminated') == 4000
    assert rtc_omni._platform_close_code(1006, 'service_unavailable') == 1013
    for notice in (
        'api_key_revoked', 'api_key_disabled', 'api_key_expired',
        'account_disabled', 'service_access_disabled', 'points_exhausted',
        'api_key_quota_exhausted',
    ):
        assert rtc_omni._platform_close_code(1006, notice) == 4005


def test_platform_session_init_echo_does_not_complete_target_configuration():
    echo = {'type': 'session.updated', 'session': {'video_enabled': True}}
    target = {'type': 'session.updated', 'session': {'video_enabled': False, 'output_media': 'json'}}
    prompted = {'type': 'session.updated', 'session': {'system_prompt': 'brew', 'tools': [{'name': 'pour'}]}}
    assert rtc_omni._platform_target_configuration(echo) is False
    assert rtc_omni._platform_target_configuration(target) is True
    assert rtc_omni._platform_target_configuration(prompted) is True
    assert rtc_omni._platform_target_configuration({'type': 'session.updated'}) is False


def test_fetch_client_secret_retries_gateway_timeouts_and_records_request_id(monkeypatch):
    import httpx
    from coffee_helper import omni_platform

    monkeypatch.setenv('COFFEE_OMNI_API_KEY', 'sk_private')
    now = 1_800_000_000
    calls = []
    delays = []

    def handler(request):
        calls.append(request.headers.get('authorization'))
        status = (502, 504, 503)[len(calls) - 1] if len(calls) < 4 else 200
        if status != 200:
            return httpx.Response(
                status, headers={'X-Request-Id': 'req-' + str(status) + ' ' * 200},
                json={'error': {'code': 'gateway'}},
            )
        return httpx.Response(200, headers={'X-Request-Id': 'req-ok'}, json={
            'session_id': 's', 'client_secret': {'value': 'once', 'expires_at': now + 60},
        })

    async def fake_sleep(delay):
        delays.append(delay)

    async def run():
        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport, follow_redirects=False, trust_env=False) as client:
            return await omni_platform.fetch_client_secret(
                client, retries=3, clock=lambda: now, sleep=fake_sleep)

    ticket = asyncio.run(run())
    assert ticket.value == 'once'
    assert delays == [0.25, 0.5, 1.0]
    assert len(calls) == 4

    async def limited():
        count = {'n': 0}

        def once(_request):
            count['n'] += 1
            return httpx.Response(
                502, headers={'X-Request-Id': 'trace-502'},
                json={'error': {'code': 'bad_gateway', 'message': 'sk_private'}},
            )

        transport = httpx.MockTransport(once)
        async with httpx.AsyncClient(transport=transport, follow_redirects=False, trust_env=False) as client:
            return await omni_platform.fetch_client_secret(client, retries=0)

    with pytest.raises(omni_platform.TicketError) as raised:
        asyncio.run(limited())
    assert raised.value.status == 502
    assert raised.value.retryable is True
    assert raised.value.request_id == 'trace-502'
    assert 'trace-502' in str(raised.value)
    assert 'sk_private' not in str(raised.value)


def test_fetch_client_secret_honors_short_retry_after_on_503_only(monkeypatch):
    import httpx
    from coffee_helper import omni_platform

    monkeypatch.setenv('COFFEE_OMNI_API_KEY', 'sk_private')
    now = 1_800_000_000
    delays = []
    statuses = iter((503, 429))

    def handler(_request):
        status = next(statuses)
        headers = {'Retry-After': '0', 'X-Request-Id': 'req-503'} if status == 503 else {'Retry-After': '60'}
        return httpx.Response(status, headers=headers, json={'error': {'code': 'busy'}})

    async def fake_sleep(delay):
        delays.append(delay)

    async def run():
        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport, follow_redirects=False, trust_env=False) as client:
            return await omni_platform.fetch_client_secret(
                client, retries=2, clock=lambda: now, sleep=fake_sleep)

    with pytest.raises(omni_platform.TicketError) as raised:
        asyncio.run(run())
    assert delays == [0.25]
    assert raised.value.status == 429
    assert raised.value.retryable is False
    assert raised.value.code == 'rate_limited'


def test_live_brew_fixes_pour_catchup_bloom_wait_and_duplicate_recommit():
    from types import SimpleNamespace
    from coffee_helper import omni_brew_workflow, rtc_omni, spoken_confirmation
    from coffee_helper.domain import Coach, Phase, Recipe

    # 1. Trailing "下一步" and "完成第N轮注水" / "然后呢？这些注水都做完了。"
    assert spoken_confirmation.report('我也放好滤纸了，下一步。', 'paper') == ('paper_placed', None)
    assert spoken_confirmation.report('好，我也完成第二轮注水了。', 'next_pour') == ('pour_ended', 2)
    assert spoken_confirmation.report('然后呢？这些注水都做完了。', 'next_pour') == ('all_pours_ended', None)
    assert spoken_confirmation.report('已经滴完了呢。', 'drawdown') == ('brew_finished', None)

    # 2. pour_ended(2) in next_pour updates pour_count 1 -> 2, triggers override, and switches workflow to start_pour_3
    coach = Coach(Recipe(pours=3, bloom_seconds=20))
    coach.powder_added = True
    coach.quality_confirmed = True
    coach.disposal_confirmed = True
    coach.dripper_returned = True
    coach.pour_count = 1
    coach.transition(Phase.NEXT, 'bloom_timer_elapsed')
    sent = []

    async def send(msg):
        sent.append(msg)

    live = SimpleNamespace(
        id='cup-fix4', epoch=1, active=True, choosing_bean=False,
        selected_bean={'id': 'ethiopia_bensa_washed_74158', 'name': '柑橘绿茶'},
        omni_stage=True, stage_live=True, coach=coach,
        omni_preparation_override=None, omni_visual=None,
    )
    wf = omni_brew_workflow.BrewWorkflow(live, send, clock=lambda: 100.0, single_node=True)
    wf.ready = True

    async def advance_pours():
        await wf.tick(greeting_done=True, camera_t=10.0)
        assert wf.definition['id'] == 'coffee-live-guide-start_pour_2'
        assert rtc_omni.accept_step_report(
            live, 'pour_ended', turn_id='omni:r2', round_number=2, model_confirmed=True
        )
        assert coach.pour_count == 2 and coach.phase == Phase.NEXT
        assert live.omni_preparation_override == 'next_pour'
        await wf.tick(greeting_done=True, camera_t=11.0)
        assert wf.definition['id'] == 'coffee-live-guide-start_pour_3'
        # Next: "这些注水都做完了" catches up to pour_count=3 and drawdown
        assert rtc_omni.accept_step_report(
            live, 'all_pours_ended', turn_id='omni:all', round_number=None, model_confirmed=True
        )
        assert coach.pour_count == 3 and coach.phase == Phase.DRAIN

    asyncio.run(advance_pours())

    # 3. Bloom wait duration reply & drawdown post-finish explanation are not falsely blocked as skips
    coach_wait = Coach(Recipe(pours=3, bloom_seconds=20))
    coach_wait.powder_added = True
    coach_wait.pour_count = 1
    coach_wait.transition(Phase.WAIT, 'user_confirmed_pour_end')
    live_wait = SimpleNamespace(choosing_bean=False, omni_stage=True, coach=coach_wait, selected_bean=live.selected_bean)
    assert not rtc_omni.unverified_skip(
        live_wait, '注完五十克水之后，等大概二十秒让咖啡粉闷蒸一下，然后就可以开始第二段注水了。'
    )

    coach_drain = Coach(Recipe(pours=3, bloom_seconds=20))
    coach_drain.powder_added = True
    coach_drain.pour_count = 3
    coach_drain.transition(Phase.DRAIN, 'user_confirmed_pour_end')
    live_drain = SimpleNamespace(choosing_bean=False, omni_stage=True, coach=coach_drain, selected_bean=live.selected_bean)
    assert not rtc_omni.unverified_skip(
        live_drain, '滴滤结束后就可以倒出来享用啦，整杯大概两分半以内完成。'
    )

    # 4. Live duplicate ASR re-commit with leading filler change ("好" -> "哦") within 2.2s is deduplicated
    logs = []
    marker = object()
    live_dup = SimpleNamespace(
        active=True, choosing_bean=False, epoch=1, coach=coach, omni_stage=True,
        resume_needs_confirmation=False,
        log_voice_session=lambda ev, **kw: logs.append((ev, kw)),
    )

    async def check_dup():
        await rtc_omni.committed(live_dup, {
            'item_id': 'grounds-1',
            'record': {'current': {'text': '好，我也加入咖啡粉了。', 'rejected': False}},
        }, connection=marker)
        await rtc_omni.committed(live_dup, {
            'item_id': 'grounds-2',
            'record': {'current': {'text': '哦，我也加入咖啡粉了。', 'rejected': False}},
        }, connection=marker)

    asyncio.run(check_dup())
    assert live_dup._omni_user_sequence == 1
    assert 'grounds-2' in live_dup._omni_duplicate_items
    assert any(ev == 'omni_user_duplicate' for ev, _ in logs)


def test_session_fd38dcb6_fixes_prompt_wait_soft_dup_and_reconnect(monkeypatch):
    import json
    import time
    from types import SimpleNamespace
    from coffee_helper import omni_brew_workflow, rtc_omni, rtc_relay, spoken_confirmation
    from coffee_helper.domain import Coach, Phase, Recipe

    # 1. fix 1: setup title & system_prompt emphasize placing dripper on carafe + reply_release_hold_ms=300
    assert '架在分享壶' in omni_brew_workflow.SINGLE_NODE_TITLES['setup']
    live_cfg = SimpleNamespace(
        choosing_bean=True, selected_bean=None, omni_stage=True, omni_video=True,
        coach=Coach(Recipe(pours=3, bloom_seconds=20)),
    )
    cfg = rtc_omni.configuration(live_cfg)['session']
    assert cfg['reply_release_hold_ms'] == 300
    assert '放好分享壶，然后架上滤杯，我们马上开始冲煮。' in cfg['system_prompt']

    # Bonus: leading "那" prefix stripped in spoken_confirmation
    assert spoken_confirmation.report('那我也放好滤纸了，下一步吧。', 'paper') == ('paper_placed', None)

    # 2. fix 4 & T1:8: bloom wait explanation & first_pour "注完闷蒸二十秒" not blocked as skips
    coach_wait = Coach(Recipe(pours=3, bloom_seconds=20))
    coach_wait.powder_added = True
    coach_wait.pour_count = 1
    coach_wait.transition(Phase.WAIT, 'user_confirmed_pour_end')
    live_wait = SimpleNamespace(
        choosing_bean=False, omni_stage=True, coach=coach_wait,
        selected_bean={'id': 'ethiopia_bensa_washed_74158', 'name': '柑橘绿茶'},
    )
    assert not rtc_omni.unverified_skip(
        live_wait, '闷蒸二十秒就好，等粉床膨胀再慢慢塌陷，到时间就可以开始第二段注水了。'
    )

    coach_first = Coach(Recipe(pours=3, bloom_seconds=20))
    coach_first.powder_added = True
    coach_first.transition(Phase.FIRST, 'user_confirmed_grounds')
    live_first = SimpleNamespace(
        choosing_bean=False, omni_stage=True, coach=coach_first,
        selected_bean=live_wait.selected_bean,
    )
    assert not rtc_omni.unverified_skip(
        live_first, '接下来开始第一段注水，从中心画圈往外注水五十克，注完闷蒸二十秒。'
    )

    # 3. fix 2/5/6: trailing duplicate utterance on finished response is soft-suppressed without cancel/reconnect
    gate = rtc_omni.GuidanceGate()
    coach_drain = Coach(Recipe(pours=3, bloom_seconds=20))
    coach_drain.powder_added = True
    coach_drain.pour_count = 3
    coach_drain.transition(Phase.DRAIN, 'user_confirmed_pour_end')
    live_gate = SimpleNamespace(
        epoch=1, choosing_bean=False, selected_bean=live_wait.selected_bean,
        omni_stage=True, coach=coach_drain,
    )
    ev_base = {'epoch': 1, 'configuration_revision': 1, 'input_revision': 10}
    assert gate.allow(live_gate, {**ev_base, 'type': 'response.created', 'response_id': 'r1'})
    assert gate.allow(live_gate, {**ev_base, 'type': 'response.utterance', 'response_id': 'r1',
                                  'utterance_id': 'r1-0', 'text': '好，第三段注水完成了。'})
    assert gate.allow(live_gate, {**ev_base, 'type': 'response.done', 'response_id': 'r1'})
    assert gate.allow(live_gate, {**ev_base, 'type': 'response.created', 'response_id': 'r2', 'input_revision': 11})
    dup_ev = {**ev_base, 'type': 'response.utterance', 'response_id': 'r1',
              'utterance_id': 'r1-2', 'text': '好，第三段注水完成了。'}
    assert not gate.allow(live_gate, dup_ev)
    assert 'r1' in gate.soft_suppressed and 'r1' not in gate.blocked
    cancelled = []

    async def fake_cancel(payload):
        cancelled.append(payload)

    asyncio.run(gate.cancel_blocked(dup_ev, fake_cancel))
    assert cancelled == []
    assert gate.recovery_required is False

    # 4. fix 2/3/5: duplicate ASR re-commit aliases source_key so _confirm_from_tool stays idempotent
    coach_rinse = Coach(Recipe(pours=3, bloom_seconds=20))
    coach_rinse.transition(Phase.RINSE, 'user_confirmed_paper')
    conn_marker = object()

    async def noop_publish():
        return None

    live_alias = SimpleNamespace(
        active=True, choosing_bean=False, epoch=1, coach=coach_rinse, omni_stage=True, stage_live=True,
        selected_bean=live_wait.selected_bean, resume_needs_confirmation=False, publish=noop_publish,
        log_voice_session=lambda *_a, **_kw: None,
    )

    async def run_alias():
        await rtc_omni.committed(live_alias, {
            'type': 'input_audio_transcription.committed', 'item_id': 'rinse-1',
            'epoch': 1, 'configuration_revision': 1, 'input_revision': 20,
            'record': {'current': {'text': '好，我润湿滤纸了。', 'rejected': False}},
        }, connection=conn_marker)
        first = await rtc_omni.confirm_from_tool(live_alias, {
            'type': 'response.tool.call', 'call_id': 'c1',
            'epoch': 1, 'configuration_revision': 1, 'input_revision': 20,
            'arguments': {'action': 'paper_rinsed'},
        }, connection=conn_marker)
        assert first['accepted'] is True
        await rtc_omni.committed(live_alias, {
            'type': 'input_audio_transcription.committed', 'item_id': 'rinse-2',
            'epoch': 1, 'configuration_revision': 1, 'input_revision': 21,
            'record': {'current': {'text': '好，我润湿滤纸了。', 'rejected': False}},
        }, connection=conn_marker)
        second = await rtc_omni.confirm_from_tool(live_alias, {
            'type': 'response.tool.call', 'call_id': 'c2',
            'epoch': 1, 'configuration_revision': 1, 'input_revision': 21,
            'arguments': {'action': 'paper_rinsed'},
        }, connection=conn_marker)
        assert second['accepted'] is True
        assert second['confirmed_action'] == 'paper_rinsed'

    asyncio.run(run_alias())

    # 5. fix 6: mid-brew WMP2 reconnect handles playback.ack before video activation without 1008 crash
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'midbrew-ticket', 'expires_at': int(time.time()) + 60, 'session_id': 'midbrew-reconnect'},
        rtc_omni.ENDPOINT, 1, 'omni-platform',
    )

    class _MockBrowser:
        def __init__(self, token):
            self.query_params = SimpleNamespace(multi_items=lambda: [('token', token)])
            self.headers = {'origin': 'https://localhost'}
            self.url = 'wss://localhost/api/live/cup/rtc/omni'
            self.scope = {}
            self.incoming = asyncio.Queue()
            self.sent = []
            self.close_code = None

        async def accept(self):
            return None

        async def receive(self):
            return await self.incoming.get()

        async def send_text(self, raw):
            self.sent.append(json.loads(raw))

        async def close(self, code=1000):
            self.close_code = code

    _END = object()

    class _MockConn:
        def __init__(self):
            self.to_srv = asyncio.Queue()
            self.from_srv = asyncio.Queue()
            self.close_code = 1000

        async def send(self, val):
            await self.to_srv.put(val)

        async def recv(self):
            return await self.to_srv.get()

        async def close(self, code=1000):
            self.close_code = code
            await self.from_srv.put(_END)

        def __aiter__(self):
            return self

        async def __anext__(self):
            v = await self.from_srv.get()
            if v is _END:
                raise StopAsyncIteration
            return v

    class _Ctx:
        def __init__(self, conn, handler):
            self.conn = conn
            self.handler = handler
            self.task = None

        async def __aenter__(self):
            self.task = asyncio.create_task(self.handler(self.conn))
            return self.conn

        async def __aexit__(self, *_a):
            await self.conn.close()
            if self.task:
                await self.task

    browser = _MockBrowser(issued['client_secret']['value'])
    live_rec = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=False,
        selected_bean=live_wait.selected_bean, omni_stage=True, omni_video=True,
        rtc_relay=relay, coach=coach_drain, omni_workflow_paused=False,
    )
    live_rec.log = lambda *_a, **_kw: None
    live_rec.log_voice_session = lambda *_a, **_kw: None
    live_rec.send = lambda _v: asyncio.sleep(0)
    live_rec.publish = lambda: asyncio.sleep(0)
    live_rec.snapshot = lambda: coach_drain.snapshot()

    async def srv_handler(conn):
        await conn.from_srv.put(json.dumps({
            'type': 'session.created', 'epoch': 0,
            'capabilities': {'wmp2': True, 'output_media': ['json']},
        }))
        await conn.recv()  # session.init
        await conn.recv()  # session.update
        await conn.from_srv.put(json.dumps({
            'type': 'session.updated', 'epoch': 1, 'ready': False,
            'session': {'video_enabled': False, 'output_media': 'json'},
        }))
        await conn.from_srv.put(json.dumps({
            'type': 'session.ready', 'epoch': 1, 'media_protocol': 'wmp2',
        }))
        for _ in range(200):
            if any(m.get('type') == 'session.ready' for m in browser.sent):
                break
            await asyncio.sleep(0.01)
        await browser.incoming.put({'type': 'websocket.receive', 'text': json.dumps({
            'type': 'playback.ack', 'epoch': 1, 'utterance_id': 'u-mid-0', 'played_samples': 0,
        })})
        # Let one watchdog cycle run to emit coffee.video.activate (or verify ack forwarded cleanly)
        await asyncio.sleep(0.05)
        await browser.incoming.put({'type': 'websocket.disconnect', 'code': 1000})

    monkeypatch.setattr(rtc_omni, '_platform_connect', lambda _ticket: _Ctx(_MockConn(), srv_handler))
    asyncio.run(asyncio.wait_for(rtc_omni.serve(browser, live_rec, lambda: None), 5))
    assert browser.close_code == 1000
    assert not any(m.get('type') == 'error' for m in browser.sent)


def test_voice_bean_selection_plural_ordinal_compound_and_safety():
    from coffee_helper.beans import BEANS

    washed, natural, brazil = BEANS[0]['id'], BEANS[1]['id'], BEANS[2]['id']

    for text, expected in (
        ('我们就选第一支柑橘绿茶吧。', washed),
        ('我选第一个吧，柑橘绿茶。', washed),
        ('我选第一个吧。', washed),
        ('咱们今天试试第二款杏子红茶吧。', natural),
        ('就选第三个', brazil),
    ):
        chosen = []

        async def choose(identifier, **_kw):
            chosen.append(identifier)
            live.choosing_bean = False
            live.selected_bean = next(b for b in BEANS if b['id'] == identifier)
            return True

        live = SimpleNamespace(
            active=True, choosing_bean=True, selected_bean=None, bean_proposal=None,
            epoch=1, coach=Coach(), choose_bean=choose,
            log_voice_session=lambda *_a, **_kw: None,
        )
        event = {
            'item_id': 'sel-' + expected,
            'source_identity': {'epoch': 1, 'configuration_revision': 1, 'input_revision': 1},
            'record': {'current': {'text': text, 'rejected': False}},
        }
        asyncio.run(rtc_omni.committed(live, event))
        assert chosen == [expected], f'failed to fast-commit: {text}'
        assert live.choosing_bean is False

    for text in (
        '我们不选第一支柑橘绿茶。',
        '第一支柑橘绿茶好喝吗？',
        '第一支柑橘绿茶和第二支杏子红茶选哪个？',
        '我想喝埃塞俄比亚',
        '给我冲杯杏子红茶，好不好？',
    ):
        chosen = []

        async def choose(identifier, **_kw):
            chosen.append(identifier)
            live.choosing_bean = False
            return True

        live = SimpleNamespace(
            active=True, choosing_bean=True, selected_bean=None, bean_proposal=None,
            epoch=1, coach=Coach(), choose_bean=choose,
            log_voice_session=lambda *_a, **_kw: None,
        )
        event = {
            'item_id': 'neg',
            'source_identity': {'epoch': 1, 'configuration_revision': 1, 'input_revision': 2},
            'record': {'current': {'text': text, 'rejected': False}},
        }
        asyncio.run(rtc_omni.committed(live, event))
        assert chosen == [], f'should not fast-commit: {text}'
        assert live.choosing_bean is True


def test_bean_selection_gate_rescue_recovers_missed_tool_call(monkeypatch):
    from coffee_helper.beans import BEANS

    washed = BEANS[0]['id']
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'bean-rescue-ticket', 'expires_at': int(time.time()) + 60, 'session_id': 'cup-rescue'},
        rtc_omni.ENDPOINT, 1, 'omni-platform',
    )
    coach = Coach()
    chosen = []
    voice_logs = []

    class _MockBrowser:
        def __init__(self, token):
            self.query_params = SimpleNamespace(multi_items=lambda: [('token', token)])
            self.headers = {'origin': 'https://localhost'}
            self.url = 'wss://localhost/api/live/cup-rescue/rtc/omni'
            self.scope = {}
            self.sent = []
            self.incoming = asyncio.Queue()
            self.close_code = None

        async def accept(self):
            pass

        async def receive(self):
            return await self.incoming.get()

        async def send_text(self, text):
            self.sent.append(json.loads(text))

        async def close(self, code=1000, reason=''):
            self.close_code = code

    _END = object()

    class _MockConn:
        def __init__(self):
            self.from_srv = asyncio.Queue()
            self.to_srv = asyncio.Queue()
            self.close_code = 1000

        async def send(self, val):
            await self.to_srv.put(val)

        async def recv(self):
            return await self.to_srv.get()

        async def close(self, code=1000):
            self.close_code = code
            await self.from_srv.put(_END)

        def __aiter__(self):
            return self

        async def __anext__(self):
            v = await self.from_srv.get()
            if v is _END:
                raise StopAsyncIteration
            return v

    class _Ctx:
        def __init__(self, conn, handler):
            self.conn = conn
            self.handler = handler
            self.task = None

        async def __aenter__(self):
            self.task = asyncio.create_task(self.handler(self.conn))
            return self.conn

        async def __aexit__(self, *_a):
            await self.conn.close()
            if self.task:
                await self.task

    browser = _MockBrowser(issued['client_secret']['value'])
    live = SimpleNamespace(
        id='cup-rescue', epoch=1, active=True, choosing_bean=True,
        selected_bean=None, bean_proposal=None, omni_stage=True, omni_video=False,
        rtc_relay=relay, coach=coach, omni_workflow_paused=False,
        bean_selection_revision=0,
    )

    async def choose(identifier, **_kw):
        chosen.append(identifier)
        live.choosing_bean = False
        live.selected_bean = next(b for b in BEANS if b['id'] == identifier)
        return True

    live.choose_bean = choose
    live.log = lambda *_a, **_kw: None
    live.log_voice_session = lambda event, **kw: voice_logs.append((event, kw))
    live.send = lambda _v: asyncio.sleep(0)
    live.publish = lambda: asyncio.sleep(0)
    live.snapshot = lambda: coach.snapshot()

    async def srv_handler(conn):
        await conn.from_srv.put(json.dumps({
            'type': 'session.created', 'epoch': 0,
            'capabilities': {'wmp2': True, 'output_media': ['json']},
        }))
        await conn.recv()  # session.init
        await conn.recv()  # session.update
        await conn.from_srv.put(json.dumps({
            'type': 'session.updated', 'epoch': 1, 'ready': False,
            'session': {'video_enabled': False, 'output_media': 'json'},
        }))
        await conn.from_srv.put(json.dumps({
            'type': 'session.ready', 'epoch': 1, 'media_protocol': 'wmp2',
        }))
        for _ in range(200):
            if any(m.get('type') == 'session.ready' for m in browser.sent):
                break
            await asyncio.sleep(0.01)
        await conn.from_srv.put(json.dumps({
            'type': 'input_audio_transcription.committed',
            'item_id': 'turn-1',
            'source_identity': {'epoch': 1, 'configuration_revision': 1, 'input_revision': 5},
            'record': {'current': {'text': '给我冲杯柑橘绿茶，好不好？', 'rejected': False}},
        }))
        await conn.from_srv.put(json.dumps({
            'type': 'response.created', 'epoch': 1, 'configuration_revision': 1,
            'input_revision': 5, 'response_id': 'resp-1',
        }))
        await conn.from_srv.put(json.dumps({
            'type': 'response.utterance', 'epoch': 1, 'configuration_revision': 1,
            'input_revision': 5, 'response_id': 'resp-1', 'utterance_id': 'resp-1-0',
            'text': '好的，柑橘绿茶，好品味！',
        }))
        await conn.from_srv.put(json.dumps({
            'type': 'response.utterance', 'epoch': 1, 'configuration_revision': 1,
            'input_revision': 5, 'response_id': 'resp-1', 'utterance_id': 'resp-1-1',
            'text': '先把分享壶放稳，再把滤杯稳稳架在分享壶口上。',
        }))
        for _ in range(200):
            if any(m.get('utterance_id') == 'resp-1-1' for m in browser.sent):
                break
            await asyncio.sleep(0.01)
        await browser.incoming.put({'type': 'websocket.disconnect', 'code': 1000})

    monkeypatch.setattr(rtc_omni, '_platform_connect', lambda _ticket: _Ctx(_MockConn(), srv_handler))
    asyncio.run(asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5))
    assert chosen == [washed]
    assert live.choosing_bean is False
    assert any(m.get('utterance_id') == 'resp-1-1' for m in browser.sent)
    assert not any(m.get('type') == 'coffee.reply.blocked' for m in browser.sent)
    assert any(ev == 'omni_selection' and kw.get('source') == 'gate_rescue' and kw.get('bean_id') == washed
               for ev, kw in voice_logs)


def test_duplicate_asr_filters_rinse_water_homophone_recommit():
    logs = []
    live = SimpleNamespace(
        active=True, choosing_bean=False, epoch=1, coach=Coach(),
        omni_stage=True, resume_needs_confirmation=False,
        log_voice_session=lambda event, **kw: logs.append((event, kw)),
    )
    conn = object()

    async def run():
        await rtc_omni.committed(live, {
            'item_id': 'u-1',
            'source_identity': {'epoch': 1, 'configuration_revision': 1, 'input_revision': 45},
            'record': {'current': {'text': '我已经倒掉润纸水了。', 'rejected': False}},
        }, connection=conn)
        await rtc_omni.committed(live, {
            'item_id': 'u-2',
            'source_identity': {'epoch': 1, 'configuration_revision': 1, 'input_revision': 46},
            'record': {'current': {'text': '我已经倒掉润湿水了。', 'rejected': False}},
        }, connection=conn)

    asyncio.run(run())
    assert 'u-2' in getattr(live, '_omni_duplicate_items', set())
    assert any(ev == 'omni_user_duplicate' and kw.get('reason') == 'duplicate_asr_commit' for ev, kw in logs)


def test_stage_utensil_intro_allowed_by_guidance_gate_and_prompted():
    live = SimpleNamespace(
        choosing_bean=False, omni_stage=True, omni_video=True, epoch=1,
        selected_bean={'id': 'ethiopia_bensa_washed_74158', 'name': '柑橘绿茶'},
        coach=Coach(),
    )
    prompt = rtc_omni.configuration(live)['session']['system_prompt']
    assert '这是手冲壶' in prompt and '这是分享壶' in prompt and '这是滤杯' in prompt and '这是滤纸' in prompt
    for sentence in (
        '这是手冲壶，用来稳定控制水流。',
        '这是分享壶，用来承接咖啡液。',
        '这是滤杯。',
        '这是滤纸，用来过滤细粉。',
        '现在先把分享壶放稳，再把滤杯稳稳架在分享壶口上。',
    ):
        assert rtc_omni.unverified_skip(live, sentence) is False, f'should allow intro: {sentence}'
    assert rtc_omni.unverified_skip(live, '现在把滤纸放进滤杯里。') is True


def test_uncertain_visual_answer_and_one_on_one_barge_in_prompt():
    coach = Coach()
    coach.phase = coach.phase.__class__('rinse')
    coach.phase_since = 40.0
    live = SimpleNamespace(
        choosing_bean=False, omni_stage=True, omni_video=True, epoch=1,
        selected_bean={'id': 'ethiopia_bensa_washed_74158', 'name': '柑橘绿茶'},
        coach=coach,
        _omni_latest_input={
            'key': (3, 3, 96), 'epoch': 1, 'text': '我放好了吗？',
        },
    )
    cfg = rtc_omni.configuration(live)['session']
    assert cfg['assistant_name'] == '' and cfg['assistant_aliases'] == []
    assert '小熊' in cfg['custom_words']
    assert '一对一实时手冲对话' in cfg['system_prompt']
    assert '闷蒸倒计时未结束前' in cfg['system_prompt']

    gate = rtc_omni.GuidanceGate()
    gate.note_input(live, {
        'type': 'input_audio_transcription.committed',
        'source_identity': {'epoch': 3, 'configuration_revision': 3, 'input_revision': 96},
        'record': {'current': {'text': '我放好了吗？', 'rejected': False}},
    })
    assert gate.allow(live, {
        'type': 'response.utterance', 'epoch': 3, 'response_id': 'resp-vis',
        'source_identity': {'epoch': 3, 'configuration_revision': 3, 'input_revision': 96},
        'text': '从画面里我暂时没看到滤杯和滤纸，镜头好像对着桌面和纸杯，不太确定滤纸有没有放好。',
    }) is True


def test_playback_interruption_clears_done_workflow_broadcast_on_user_commit_or_supersede():
    logs = []
    live = SimpleNamespace(active=True, log=lambda _name, ev: logs.append(ev))
    greeting = SimpleNamespace(responses=set())
    sent = []

    async def send(ev):
        sent.append(ev)

    async def run():
        guard = rtc_omni.PlaybackInterruption()
        guard.observe({'type': 'session.ready', 'epoch': 3})
        guard.observe({'type': 'response.utterance', 'epoch': 3, 'response_id': 'workflow-rinse-1'})
        guard.observe({'type': 'response.done', 'epoch': 3, 'response_id': 'workflow-rinse-1'})
        guard.observe({'type': 'playback.started', 'epoch': 3, 'response_id': 'workflow-rinse-1',
                       'utterance_id': 'workflow-rinse-1-0'})
        res = await guard.request({'type': 'coffee.playback.interrupt', 'epoch': 3,
                                   'response_id': 'workflow-rinse-1', 'utterance_id': 'workflow-rinse-1-0'},
                                  live=live, greeting=greeting, send=send)
        assert res['accepted'] is False and res['reason'] == 'awaiting_native_input'
        res, handled = await guard.event({
            'type': 'input_audio_transcription.committed',
            'source_identity': {'epoch': 3},
            'record': {'current': {'text': '放好了吗？', 'end_sample': 4800, 'rejected': False}},
        }, live=live, greeting=greeting, send=send)
        assert handled is False
        assert res is not None and res['accepted'] is True and res['reason'] == 'workflow_playback_superseded'
        assert not sent

        guard2 = rtc_omni.PlaybackInterruption()
        guard2.observe({'type': 'session.ready', 'epoch': 3})
        guard2.observe({'type': 'response.utterance', 'epoch': 3, 'response_id': 'r-old'})
        guard2.observe({'type': 'playback.started', 'epoch': 3, 'response_id': 'r-old', 'utterance_id': 'r-old-0'})
        await guard2.request({'type': 'coffee.playback.interrupt', 'epoch': 3,
                              'response_id': 'r-old', 'utterance_id': 'r-old-0'},
                             live=live, greeting=greeting, send=send)
        res2, handled2 = await guard2.event({
            'type': 'response.utterance', 'epoch': 3, 'response_id': 'r-new', 'utterance_id': 'r-new-0',
            'text': '好的，我看一下。',
        }, live=live, greeting=greeting, send=send)
        assert handled2 is False
        assert res2 is not None and res2['accepted'] is True and res2['reason'] == 'native_playback_superseded'

    asyncio.run(run())
