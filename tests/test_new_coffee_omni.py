"""Omni .225 endpoint, lip-sync relay, and native brew projection."""
import asyncio
import json
import time
from types import SimpleNamespace

import pytest

from coffee_helper import rtc_omni, rtc_relay, rtc_voice
from coffee_helper.domain import Coach, Recipe
from coffee_helper.omni_brew_workflow import WORKFLOW_ID, BrewWorkflow


def test_omni_endpoint_defaults_and_rejects_unsafe_urls(monkeypatch):
    monkeypatch.delenv('COFFEE_OMNI_URL', raising=False)
    assert rtc_omni.omni_endpoint() == rtc_omni.ENDPOINT == 'ws://127.0.0.1:30015/v1/realtime'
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
    assert asyncio.run(rtc_omni.warm_prefix()) is True
    assert seen['endpoint'] == 'ws://36.103.198.225:30235/v1/realtime'
    assert seen['kwargs']['max_size'] == 2 * 1024 * 1024
    assert seen['kwargs']['additional_headers'] == {'Authorization': 'Bearer warm-token'}
    assert socket.sent[0]['session']['lip_sync'] is True
    monkeypatch.setenv('COFFEE_OMNI_URL', 'not a url')
    explicit = _ScriptedSocket([
        json.dumps({'type': 'session.created', 'epoch': 1}),
        json.dumps({'type': 'error'}),
    ])

    def connect_explicit(endpoint, **kwargs):
        seen['explicit'] = endpoint
        return _ScriptedConnect(explicit)

    monkeypatch.setattr(rtc_omni, 'connect', connect_explicit)
    assert asyncio.run(rtc_omni.warm_prefix('ws://omni.test/v1/realtime')) is True
    assert seen['explicit'] == 'ws://omni.test/v1/realtime'
    assert 'lip_sync' not in explicit.sent[0]['session']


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
        live.selected_bean = {'id': 'yunnan'}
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


def test_serve_forwards_lip_sync_and_drops_retired_visemes(monkeypatch):
    from websockets.asyncio.server import serve as serve_ws

    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'upstream-secret', 'expires_at': int(time.time()) + 60},
        'https://localhost', 1, 'omni')
    browser = _Browser(issued['client_secret']['value'])
    logs = []
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=False, selected_bean={'id': 'yunnan'},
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
        async with serve_ws(handler, '127.0.0.1', 0, compression=None) as server:
            port = server.sockets[0].getsockname()[1]
            monkeypatch.setenv('COFFEE_OMNI_URL', f'ws://127.0.0.1:{port}/v1/realtime')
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
