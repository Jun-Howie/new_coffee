import asyncio
import json
import struct
import time
from types import SimpleNamespace

import pytest
from websockets.datastructures import Headers
from websockets.exceptions import InvalidStatus
from websockets.http11 import Response

from coffee_helper import rtc_omni, rtc_relay
from coffee_helper.domain import Coach, Recipe


class _Params:
    def __init__(self, token):
        self.token = token

    def multi_items(self):
        return [('token', self.token)]


class _Browser:
    def __init__(self, token):
        self.query_params = _Params(token)
        self.headers = {'origin': 'https://localhost'}
        self.url = 'wss://localhost/api/live/cup/rtc/omni'
        self.scope = {}
        self.incoming = asyncio.Queue()
        self.sent = []

    async def accept(self):
        return None

    async def receive(self):
        return await self.incoming.get()

    async def send_text(self, raw):
        self.sent.append(json.loads(raw))

    async def close(self, code=1000):
        self.close_code = code


_CLOSED = object()


class _RelaySocket:
    """In-process relay side of the public platform websocket."""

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
        if value is _CLOSED:
            raise StopAsyncIteration
        if isinstance(value, BaseException):
            raise value
        return value


class _ServiceSocket:
    """Test service side paired with :class:`_RelaySocket`."""

    def __init__(self, relay):
        self.relay = relay

    async def send(self, value):
        await self.relay.from_service.put(value)

    async def recv(self):
        return await self.relay.to_service.get()

    async def close(self, code=1000):
        self.relay.close_code = code
        await self.relay.from_service.put(_CLOSED)


class _InProcessConnect:
    def __init__(self, handler):
        self.relay = _RelaySocket()
        self.service = _ServiceSocket(self.relay)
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


def _wmp2(stream, codec, media_ms, duration_ms, payload, sequence=0):
    return struct.pack(
        '>4sBBIdIfH', b'WMP2', stream, codec, sequence,
        1_800_000_000_000.0, media_ms, duration_ms, 420,
    ) + payload


def _audio(media_ms=0):
    pair = struct.pack('>4sBHHh', b'APR1', 1, 2, 2, 0) + b'aa' + b'bb'
    return _wmp2(3, 1, media_ms, 20, pair)


def _video(media_ms=0):
    return _wmp2(2, 2, media_ms, 1000, b'\x00\x00\x00\x01\x65')


def test_wmp2_packet_validates_paired_opus_and_first_zero_video_timestamp():
    assert rtc_omni.wmp2_packet(_audio())['stream'] == 'audio.pair'
    silent_ref = struct.pack('>4sBHHh', b'APR1', 2, 2, 0, 0) + b'aa'
    assert rtc_omni.wmp2_packet(_wmp2(3, 1, 0, 20, silent_ref))['stream'] == 'audio.pair'
    assert rtc_omni.wmp2_packet(_video())['stream'] == 'video'
    gate = rtc_omni.VideoInput(True)
    assert gate.allow(
        {'type': 'input_video_frame.append', 'capture_us': 0},
        updated=True, ready=True, now=1,
    )
    broken = bytearray(_audio())
    broken[28:32] = b'NOPE'
    try:
        rtc_omni.wmp2_packet(bytes(broken))
    except ValueError:
        pass
    else:
        raise AssertionError('malformed APR1 payload was accepted')
    missing_ref = struct.pack('>4sBHHh', b'APR1', 0, 2, 0, 0) + b'aa'
    try:
        rtc_omni.wmp2_packet(_wmp2(3, 1, 0, 20, missing_ref))
    except ValueError:
        pass
    else:
        raise AssertionError('AEC packet without reference or silence marker was accepted')

    init = rtc_omni.wmp2_session_init(video_enabled=True)
    assert init == {
        'type': 'session.init', 'media_protocol': 'wmp2',
        'audio': {
            'codec': 'opus', 'sample_rate': 16000, 'channels': 1,
            'frame_duration_ms': 20, 'bitrate_bps': 24000,
            'use_aec_ref': True,
        },
        'video': {'codec': 'h264', 'width': 960, 'height': 540},
    }
    assert rtc_omni.wmp2_session_init(video_enabled=False)['video'] == {'codec': 'off'}


def test_platform_ticket_is_reused_only_for_documented_pre_exchange_503_codes():
    def failure(status, code):
        body = json.dumps({'error': {'code': code}}).encode()
        return InvalidStatus(Response(status, 'failure', Headers(), body))

    assert rtc_omni._retryable_platform_handshake(failure(503, 'no_instance'))
    assert rtc_omni._retryable_platform_handshake(failure(503, 'gateway_unavailable'))
    assert rtc_omni._platform_handshake_status(failure(503, 'no_instance')) == 503
    assert not rtc_omni._retryable_platform_handshake(failure(503, 'dependency_unavailable'))
    assert not rtc_omni._retryable_platform_handshake(failure(440, 'no_instance'))


@pytest.mark.parametrize(('upstream_code', 'notice', 'browser_code'), [
    (1000, None, 1000),
    (4401, None, 4401),
    (4005, None, 4005),
    (1001, None, 1001),
    (1013, None, 1013),
    (1006, 'client_secret_used', 4401),
    (1006, 'authentication_failed', 4401),
    (1006, 'api_key_revoked', 4005),
    (1006, 'server_shutdown', 1001),
    (1006, 'service_unavailable', 1013),
])
def test_platform_close_preserves_authentication_lifecycle(
        upstream_code, notice, browser_code):
    assert rtc_omni._platform_close_code(upstream_code, notice) == browser_code


def test_platform_notice_accepts_only_documented_codes():
    assert rtc_omni._platform_notice({
        'type': 'error', 'code': 'client_secret_expired', 'message': 'sensitive',
    }) == 'client_secret_expired'
    assert rtc_omni._platform_notice({
        'type': 'error', 'code': 'untrusted',
    }) is None


def test_platform_connector_has_no_authorization_header_and_rejects_redirect(monkeypatch):
    redirect = RuntimeError('redirect')
    fixed = rtc_omni._FixedOriginConnect('wss://api.lizilizi.com/v1/realtime')
    assert fixed.process_redirect(redirect) is redirect

    seen = {}

    class Capture:
        def __init__(self, *args, **kwargs):
            seen['args'], seen['kwargs'] = args, kwargs

        async def __aenter__(self):
            return 'socket'

        async def __aexit__(self, *_args):
            return False

    monkeypatch.setattr(rtc_omni, '_FixedOriginConnect', Capture)
    ticket = rtc_omni.omni_platform.EphemeralTicket(
        session_id='s', value='once+only', expires_at=int(time.time()) + 60)

    async def run():
        connector = rtc_omni._PlatformConnect(ticket)
        assert await connector.__aenter__() == 'socket'
        await connector.__aexit__(None, None, None)

    asyncio.run(run())
    assert seen['args'] == ('wss://api.lizilizi.com/v1/realtime?token=once%2Bonly',)
    assert seen['kwargs']['proxy'] is None
    assert seen['kwargs']['logger'] is rtc_omni._QUIET_LOGGER
    assert 'additional_headers' not in seen['kwargs']


def test_platform_connector_retries_exactly_once_for_safe_503(monkeypatch):
    body = json.dumps({'error': {'code': 'gateway_unavailable'}}).encode()
    failure = InvalidStatus(Response(503, 'failure', Headers(), body))
    attempts = []

    class Flaky:
        def __init__(self, *_args, **_kwargs):
            attempts.append(self)

        async def __aenter__(self):
            if len(attempts) == 1:
                raise failure
            return 'socket'

        async def __aexit__(self, *_args):
            return False

    async def no_sleep(_delay):
        return None

    monkeypatch.setattr(rtc_omni, '_FixedOriginConnect', Flaky)
    monkeypatch.setattr(rtc_omni.asyncio, 'sleep', no_sleep)
    ticket = rtc_omni.omni_platform.EphemeralTicket(
        session_id='s', value='once', expires_at=int(time.time()) + 60)

    async def run():
        connector = rtc_omni._PlatformConnect(ticket)
        assert await connector.__aenter__() == 'socket'
        await connector.__aexit__(None, None, None)

    asyncio.run(run())
    assert len(attempts) == 2


def test_platform_relay_initializes_wmp2_and_forwards_binary_and_clock(monkeypatch):
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'one-use-upstream-ticket', 'expires_at': int(time.time()) + 60,
         'session_id': 'platform-relay-1'},
        rtc_omni.ENDPOINT, 1, 'omni-platform',
    )
    browser = _Browser(issued['client_secret']['value'])
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=True,
        selected_bean=None,
        omni_stage=False, omni_video=True, rtc_relay=relay,
        coach=Coach(Recipe()),
    )
    live.log = lambda *_args: None

    async def send(_value):
        return None

    live.send = send
    seen = {}

    async def wait_browser(kind, count=1):
        for _ in range(1000):
            rows = [item for item in browser.sent if item.get('type') == kind]
            if len(rows) >= count:
                return rows[count - 1]
            await asyncio.sleep(0)
        raise AssertionError(f'browser did not receive {kind}')

    async def handler(connection):
        await connection.send(json.dumps({
            'type': 'session.created', 'epoch': 0,
            'capabilities': {'wmp2': True, 'output_media': ['json']},
        }))
        seen['init'] = json.loads(await connection.recv())
        seen['config'] = json.loads(await connection.recv())
        assert seen['config']['session']['video_enabled'] is False
        assert seen['config']['session']['output_media'] == 'json'
        assert seen['init']['video']['codec'] == 'h264'
        await connection.send(json.dumps({
            'type': 'session.updated', 'epoch': 1, 'ready': False,
            'session': {'video_enabled': False, 'output_media': 'json'},
        }))
        await connection.send(json.dumps({
            'type': 'session.ready', 'epoch': 1, 'media_protocol': 'wmp2',
        }))
        await wait_browser('session.ready')

        sync = {'type': 'clock.sync', 'client_send_wall_ms': 1_800_000_000_010.0}
        await browser.incoming.put({'type': 'websocket.receive', 'text': json.dumps(sync)})
        seen['sync'] = json.loads(await connection.recv())
        ack = {**sync, 'type': 'clock.sync.ack',
               'server_recv_wall_ms': 1_800_000_000_011.0,
               'server_send_wall_ms': 1_800_000_000_012.0}
        await connection.send(json.dumps(ack))
        await wait_browser('clock.sync.ack')

        # First ready unlocks exactly one audio pair, then the browser requests
        # the documented camera preparation epoch.
        await browser.incoming.put({'type': 'websocket.receive', 'bytes': _audio()})
        seen['first_audio'] = await connection.recv()
        await browser.incoming.put({'type': 'websocket.receive', 'text': json.dumps({
            'type': 'session.update', 'session': {'video_enabled': True},
        })})
        seen['video_update'] = json.loads(await connection.recv())
        await connection.send(json.dumps({
            'type': 'session.updated', 'epoch': 2, 'ready': False,
            'session': {'video_enabled': True},
        }))
        await wait_browser('session.updated', 2)
        await browser.incoming.put({'type': 'websocket.receive', 'bytes': _video()})
        seen['video'] = await connection.recv()
        assert not [item for item in browser.sent if item.get('type') == 'workflow.result']
        await connection.send(json.dumps({'type': 'session.ready', 'epoch': 2}))
        await wait_browser('session.ready', 2)
        seen['greeting'] = json.loads(await asyncio.wait_for(connection.recv(), 1))

        await connection.send(json.dumps({'type': 'heartbeat.ping', 'seq': 7, 'ts': 8}))
        seen['pong'] = json.loads(await connection.recv())
        await browser.incoming.put({'type': 'websocket.receive', 'bytes': _audio()})
        seen['audio'] = await connection.recv()
        await connection.close()

    async def run():
        monkeypatch.setattr(
            rtc_omni, '_platform_connect', lambda _ticket: _InProcessConnect(handler))
        await asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5)

    asyncio.run(run())
    assert seen['init']['type'] == 'session.init'
    assert 'protocol_id' not in seen['init']
    assert 'session_config' not in seen['init']
    assert seen['greeting']['type'] == 'workflow.start'
    assert seen['sync']['type'] == 'clock.sync'
    assert seen['first_audio'] == _audio()
    assert seen['video_update'] == {
        'type': 'session.update', 'session': {'video_enabled': True},
    }
    assert seen['pong'] == {'type': 'heartbeat.pong', 'seq': 7, 'ts': 8}
    assert seen['audio'] == _audio()
    assert seen['video'] == _video()


@pytest.mark.parametrize('video_enabled', [True, False])
def test_platform_complete_init_precedes_ready_and_sends_no_legacy_media(
        monkeypatch, video_enabled):
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'one-use-upstream-ticket', 'expires_at': int(time.time()) + 60,
         'session_id': 'platform-relay-2'},
        rtc_omni.ENDPOINT, 1, 'omni-platform',
    )
    browser = _Browser(issued['client_secret']['value'])
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=True,
        selected_bean=None,
        omni_stage=False, omni_video=video_enabled, rtc_relay=relay,
        coach=Coach(Recipe()),
    )
    logs = []
    live.log = lambda _name, event: logs.append(event)

    async def send(_value):
        return None

    live.send = send
    seen = {}

    async def handler(connection):
        await connection.send(json.dumps({
            'type': 'session.created', 'epoch': 0,
            'capabilities': {'wmp2': True, 'output_media': ['json']},
        }))
        seen['init'] = json.loads(await connection.recv())
        seen['config'] = json.loads(await connection.recv())
        await connection.send(json.dumps({
            'type': 'session.updated', 'epoch': 1, 'ready': False,
            'session': {'video_enabled': False, 'output_media': 'json'},
        }))
        await connection.send(json.dumps({
            'type': 'session.ready', 'epoch': 1, 'media_protocol': 'wmp2',
        }))

        if video_enabled:
            await browser.incoming.put({
                'type': 'websocket.receive', 'bytes': _audio(),
            })
            seen['first_audio'] = await connection.recv()
            await browser.incoming.put({'type': 'websocket.receive', 'text': json.dumps({
                'type': 'session.update', 'session': {'video_enabled': True},
            })})
            seen['video_update'] = json.loads(await connection.recv())
            await connection.send(json.dumps({
                'type': 'session.updated', 'epoch': 2, 'ready': False,
                'session': {'video_enabled': True},
            }))
            await browser.incoming.put({
                'type': 'websocket.receive', 'bytes': _video(),
            })
            seen['first_video'] = await connection.recv()
            await connection.send(json.dumps({'type': 'session.ready', 'epoch': 2}))
            seen['greeting'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
            try:
                seen['duplicate'] = json.loads(
                    await asyncio.wait_for(connection.recv(), .05))
            except asyncio.TimeoutError:
                seen['duplicate'] = None
        else:
            seen['greeting'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        await connection.close()

    async def run():
        monkeypatch.setattr(
            rtc_omni, '_platform_connect', lambda _ticket: _InProcessConnect(handler))
        await asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5)

    asyncio.run(run())
    assert seen['init']['type'] == 'session.init'
    assert 'protocol_id' not in seen['init']
    assert 'session_config' not in seen['init']
    assert seen['config']['type'] == 'session.update'
    assert seen['config']['session']['video_enabled'] is False
    assert seen['config']['session']['output_media'] == 'json'
    if video_enabled:
        assert seen['init']['video']['codec'] == 'h264'
    else:
        assert seen['init']['video'] == {'codec': 'off'}
    assert seen['greeting']['type'] == 'workflow.start'
    if video_enabled:
        assert seen['first_audio'] == _audio()
        assert seen['video_update']['session'] == {'video_enabled': True}
        assert seen['first_video'] == _video()
        assert seen['duplicate'] is None
    placeholders = [
        event for event in logs
        if event.get('type') == 'coffee.camera.placeholder_forwarded'
    ]
    assert placeholders == []


def test_platform_relay_logs_wmp2_milestones_and_browser_disconnect(monkeypatch):
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'one-use-upstream-ticket', 'expires_at': int(time.time()) + 60,
         'session_id': 'platform-relay-disconnect'},
        rtc_omni.ENDPOINT, 1, 'omni-platform',
    )
    browser = _Browser(issued['client_secret']['value'])
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=True,
        selected_bean=None,
        omni_stage=False, omni_video=True, rtc_relay=relay,
        coach=Coach(Recipe()),
    )
    logs = []
    live.log = lambda _name, event: logs.append(event)

    async def send(_value):
        return None

    live.send = send

    async def handler(connection):
        await connection.send(json.dumps({
            'type': 'session.created', 'epoch': 0,
            'capabilities': {'wmp2': True, 'output_media': ['json']},
        }))
        await connection.recv()  # session.init
        await connection.recv()  # session.update
        await connection.send(json.dumps({
            'type': 'session.updated', 'epoch': 1, 'ready': False,
            'session': {'video_enabled': False, 'output_media': 'json'},
        }))
        await connection.send(json.dumps({
            'type': 'session.ready', 'epoch': 1, 'media_protocol': 'wmp2',
        }))
        await browser.incoming.put({
            'type': 'websocket.receive',
            'text': json.dumps({'type': 'clock.sync', 'client_send_wall_ms': 1700000000000}),
        })
        await connection.recv()  # clock.sync
        await browser.incoming.put({'type': 'websocket.receive', 'bytes': _audio()})
        await connection.recv()  # audio.pair
        await browser.incoming.put({
            'type': 'websocket.receive',
            'text': json.dumps({'type': 'session.update', 'session': {'video_enabled': True}}),
        })
        await connection.recv()  # session.update video_enabled=True
        await browser.incoming.put({'type': 'websocket.disconnect', 'code': 1000})
        await asyncio.sleep(0.2)

    async def run():
        monkeypatch.setattr(
            rtc_omni, '_platform_connect', lambda _ticket: _InProcessConnect(handler))
        await asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5)

    asyncio.run(run())
    types = [event.get('type') for event in logs]
    assert 'coffee.clock.sync.started' in types
    assert 'coffee.audio.first_packet' in types
    assert 'coffee.video.enable_requested' in types
    closed = [event for event in logs if event.get('type') == 'coffee.connection.closed']
    assert len(closed) == 1
    assert closed[0]['reason'] == 'browser_disconnect'


def test_wmp2_video_input_allows_1hz_warmup_retries_before_ready():
    gate = rtc_omni.VideoInput(True)
    frame = lambda t: {'type': 'input_video_frame.append', 'capture_us': t}
    assert gate.allow(frame(0), updated=True, ready=False, now=1.0, wmp2=True)
    assert not gate.allow(frame(100_000), updated=True, ready=False, now=1.05, wmp2=True)
    assert gate.allow(frame(200_000), updated=True, ready=False, now=1.2, wmp2=True)
    assert gate.allow(frame(1_000_000), updated=True, ready=False, now=2.0, wmp2=True)
    assert not gate.allow(frame(1_400_000), updated=True, ready=True, now=2.4, wmp2=True)
    assert gate.allow(frame(2_000_000), updated=True, ready=True, now=3.0, wmp2=True)

    shared_origin_gate = rtc_omni.VideoInput(True)
    assert shared_origin_gate.allow(frame(1_250_000), updated=True, ready=False, now=1.0, wmp2=True)
    legacy_gate = rtc_omni.VideoInput(True)
    with pytest.raises(ValueError):
        legacy_gate.allow(frame(1_250_000), updated=True, ready=False, now=1.0, wmp2=False)


def test_choose_from_tool_rescues_named_order_when_parallel_asr_hallucinates_wake_filler():
    chosen = []

    async def choose_bean(bean_id, **_kwargs):
        chosen.append(bean_id)
        live.choosing_bean = False
        live.selected_bean = next(bean for bean in rtc_omni.BEANS if bean['id'] == bean_id)
        return True

    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=True, selected_bean=None,
        coach=Coach(Recipe()), choose_bean=choose_bean,
        log_voice_session=lambda *_args, **_kwargs: None,
    )
    key = (1, 1, 2)
    live._omni_latest_input = {
        'key': key, 'epoch': 1, 'connection': None, 'turn': 'omni:turn-2',
        'version': 1, 'text': '小熊，你好。',
    }
    call = {
        'type': 'response.tool.call', 'call_id': 'c1', 'epoch': 1,
        'configuration_revision': 1, 'input_revision': 2,
        'name': 'choose_coffee_bean',
        'arguments': {
            'bean_id': 'ethiopia_bensa_washed_74158',
            'transcript': '我想喝柑橘绿茶的水洗埃塞。',
            'evidence': '我想喝柑橘绿茶的水洗埃塞',
            'basis': 'named_order',
        },
    }
    # Negated supplied transcript must still be rejected.
    bad_call = {
        **call,
        'arguments': {
            'bean_id': 'ethiopia_bensa_washed_74158',
            'transcript': '我不想喝柑橘绿茶。',
            'evidence': '我不想喝柑橘绿茶',
            'basis': 'named_order',
        },
    }

    async def run():
        rejected = await rtc_omni.choose_from_tool(live, bad_call)
        assert rejected['accepted'] is False
        accepted = await rtc_omni.choose_from_tool(live, call)
        assert accepted['accepted'] is True
        assert accepted['bean']['id'] == 'ethiopia_bensa_washed_74158'

    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_washed_74158']


def test_platform_stage_defers_video_and_starts_greeting_immediately_on_epoch2(monkeypatch):
    monkeypatch.setenv('COFFEE_DEFER_VIDEO', '1')
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'one-use-upstream-ticket', 'expires_at': int(time.time()) + 60,
         'session_id': 'platform-relay-defer-video'},
        rtc_omni.ENDPOINT, 1, 'omni-platform',
    )
    browser = _Browser(issued['client_secret']['value'])
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=True,
        selected_bean=None,
        omni_stage=True, omni_video=True, rtc_relay=relay,
        coach=Coach(Recipe()),
    )
    live.log = lambda *_args: None

    async def send(_value):
        return None

    live.send = send
    seen = {}

    async def handler(connection):
        await connection.send(json.dumps({
            'type': 'session.created', 'epoch': 0,
            'capabilities': {'wmp2': True, 'output_media': ['json']},
        }))
        await connection.recv()  # session.init
        await connection.recv()  # session.update
        await connection.send(json.dumps({
            'type': 'session.updated', 'epoch': 1, 'ready': False,
            'session': {'video_enabled': False, 'output_media': 'json'},
        }))
        await connection.send(json.dumps({
            'type': 'session.ready', 'epoch': 1, 'media_protocol': 'wmp2',
        }))
        seen['greeting'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        await connection.close()

    async def run():
        monkeypatch.setattr(
            rtc_omni, '_platform_connect', lambda _ticket: _InProcessConnect(handler))
        await asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5)

    asyncio.run(run())
    assert seen['greeting']['type'] == 'workflow.start'
    assert seen['greeting']['workflow_id'] == 'coffee-greeting'


def test_platform_relay_high_rtt_audio_fallback_starts_greeting_without_extra_update(monkeypatch):
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'one-use-upstream-ticket', 'expires_at': int(time.time()) + 60,
         'session_id': 'platform-relay-high-rtt'},
        rtc_omni.ENDPOINT, 1, 'omni-platform',
    )
    browser = _Browser(issued['client_secret']['value'])
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=True,
        selected_bean=None,
        omni_stage=False, omni_video=True, rtc_relay=relay,
        coach=Coach(Recipe()),
    )
    logs = []
    notices = []
    live.log = lambda _name, event: logs.append(event)

    async def send(value):
        notices.append(value)

    live.send = send
    seen = {}

    async def handler(connection):
        await connection.send(json.dumps({
            'type': 'session.created', 'epoch': 0,
            'capabilities': {'wmp2': True, 'output_media': ['json']},
        }))
        await connection.recv()  # session.init
        await connection.recv()  # session.update
        await connection.send(json.dumps({
            'type': 'session.updated', 'epoch': 1, 'ready': False,
            'session': {'video_enabled': False, 'output_media': 'json'},
        }))
        await connection.send(json.dumps({
            'type': 'session.ready', 'epoch': 1, 'media_protocol': 'wmp2',
        }))
        await browser.incoming.put({
            'type': 'websocket.receive',
            'text': json.dumps({'type': 'session.update', 'session': {'video_enabled': False}}),
        })
        seen['next_upstream'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        await connection.close()

    async def run():
        monkeypatch.setattr(
            rtc_omni, '_platform_connect', lambda _ticket: _InProcessConnect(handler))
        await asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5)

    asyncio.run(run())
    assert seen['next_upstream']['type'] == 'workflow.start'
    assert seen['next_upstream']['workflow_id'] == 'coffee-greeting'
    assert any(event.get('type') == 'coffee.video.fallback_audio_only' and event.get('reason') == 'high_rtt'
               for event in logs)
    assert any(notice.get('code') == 'camera_latency_fallback' for notice in notices)


def test_platform_relay_reopens_audio_gate_after_fallback_timeout_and_reconnects_if_stuck_preparing(monkeypatch):
    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': 'one-use-upstream-ticket', 'expires_at': int(time.time()) + 60,
         'session_id': 'platform-relay-gate-timeout'},
        rtc_omni.ENDPOINT, 1, 'omni-platform',
    )
    browser = _Browser(issued['client_secret']['value'])
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=True,
        selected_bean=None,
        omni_stage=False, omni_video=True, rtc_relay=relay,
        coach=Coach(Recipe()),
    )
    logs = []
    live.log = lambda _name, event: logs.append(event)

    async def send(_value):
        return None

    live.send = send
    seen = {}
    clock = [1000.0]
    orig_sleep = asyncio.sleep

    async def fast_sleep(delay):
        if delay == 1:
            clock[0] += 1.0
            await orig_sleep(0.01)
            return
        await orig_sleep(delay)

    async def handler(connection):
        await connection.send(json.dumps({
            'type': 'session.created', 'epoch': 0,
            'capabilities': {'wmp2': True, 'output_media': ['json']},
        }))
        await connection.recv()  # session.init
        await connection.recv()  # session.update
        await connection.send(json.dumps({
            'type': 'session.updated', 'epoch': 1, 'ready': False,
            'session': {'video_enabled': False, 'output_media': 'json'},
        }))
        await connection.send(json.dumps({
            'type': 'session.ready', 'epoch': 1, 'media_protocol': 'wmp2',
        }))
        await browser.incoming.put({'type': 'websocket.receive', 'bytes': _audio(0)})
        seen['first_audio'] = await connection.recv()
        await browser.incoming.put({
            'type': 'websocket.receive',
            'text': json.dumps({'type': 'session.update', 'session': {'video_enabled': True}}),
        })
        await connection.recv()  # video_enabled=True
        await browser.incoming.put({
            'type': 'websocket.receive',
            'text': json.dumps({'type': 'session.update', 'session': {'video_enabled': False}}),
        })
        await connection.recv()  # video_enabled=False
        # In-flight audio arriving while audio_ready is False must be dropped, not 1008-fatal.
        await browser.incoming.put({'type': 'websocket.receive', 'bytes': _audio(20)})
        for _ in range(100):
            if any(event.get('type') == 'coffee.audio_gate.timeout_reopened' for event in logs):
                break
            await orig_sleep(0.01)
        assert any(event.get('type') == 'coffee.audio_gate.timeout_reopened' for event in logs)
        await browser.incoming.put({'type': 'websocket.receive', 'bytes': _audio(40)})
        while True:
            packet = await asyncio.wait_for(connection.recv(), 1)
            if isinstance(packet, (bytes, bytearray)):
                seen['resumed_audio'] = packet
                break
        # If upstream is still stuck preparing, relay triggers a clean 1012 reconnect.
        await connection.send(json.dumps({
            'type': 'error',
            'message': 'Session is preparing; wait for session.ready before sending audio',
        }))
        await orig_sleep(0.05)

    async def run():
        fake_time = SimpleNamespace(time=time.time, monotonic=lambda: clock[0])
        monkeypatch.setattr(rtc_omni, 'time', fake_time)
        monkeypatch.setattr(rtc_omni.asyncio, 'sleep', fast_sleep)
        monkeypatch.setattr(
            rtc_omni, '_platform_connect', lambda _ticket: _InProcessConnect(handler))
        await asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5)

    asyncio.run(run())
    assert seen['first_audio'] == _audio(0)
    assert seen['resumed_audio'] == _audio(40)
    assert any(event.get('type') == 'coffee.audio_gate.reconnect'
               and event.get('reason') == 'upstream_stuck_preparing' for event in logs)
    assert browser.close_code == 1012


def test_is_custom_words_hallucination_filters_hotword_dumps_without_false_positives():
    dump = '，'.join(rtc_omni.CUSTOM_WORDS)
    assert rtc_omni.is_custom_words_hallucination(dump) is True
    assert rtc_omni.is_custom_words_hallucination('滤纸，滤杯，分享壶，润纸水，手冲胡') is True
    assert rtc_omni.is_custom_words_hallucination('我想喝柑橘绿茶，水洗埃塞俄比亚') is False
    assert rtc_omni.is_custom_words_hallucination('滤纸、滤杯、分享壶我都放好了') is False
    assert rtc_omni.is_custom_words_hallucination('手冲壶，分享壶，滤杯，滤纸，我都准备好了，开始吧') is False


def test_direct_wmp2_provider_connects_directly_without_platform_ticket(monkeypatch):
    monkeypatch.delenv('COFFEE_OMNI_URL', raising=False)
    monkeypatch.delenv('COFFEE_DEFER_VIDEO', raising=False)
    assert rtc_omni.direct_omni_endpoint() is None
    assert rtc_omni.defer_video_until_bean() is False
    direct_url = 'ws://36.103.198.225:20125/v1/realtime'
    monkeypatch.setenv('COFFEE_OMNI_URL', direct_url)
    assert rtc_omni.direct_omni_endpoint() == direct_url

    relay = rtc_relay.RelaySession()
    issued = relay.issue(
        {'value': '', 'expires_at': int(time.time()) + 60, 'session_id': 'direct-cup'},
        direct_url, 1, rtc_omni._DIRECT_WMP2_PROVIDER,
    )
    browser = _Browser(issued['client_secret']['value'])
    live = SimpleNamespace(
        id='cup', epoch=1, active=True, choosing_bean=True,
        selected_bean=None,
        omni_stage=True, omni_video=True, rtc_relay=relay,
        coach=Coach(Recipe()),
    )
    logs = []
    live.log = lambda _name, event: logs.append(event)

    async def send(_value):
        return None

    live.send = send
    seen = {}

    async def handler(connection):
        await connection.send(json.dumps({
            'type': 'session.created', 'epoch': 0,
            'capabilities': {'wmp2': True, 'output_media': ['json']},
        }))
        seen['init'] = json.loads(await connection.recv())
        seen['config'] = json.loads(await connection.recv())
        await connection.send(json.dumps({
            'type': 'session.updated', 'epoch': 1, 'ready': False,
            'session': {'video_enabled': False, 'output_media': 'json'},
        }))
        await connection.send(json.dumps({
            'type': 'session.ready', 'epoch': 1, 'media_protocol': 'wmp2',
        }))
        for _ in range(100):
            if any(m.get('type') == 'session.ready' for m in browser.sent):
                break
            await asyncio.sleep(0.01)
        # Default stage startup configures audio + H.264 camera once at opening
        # so post-bean-selection never pauses the microphone to activate video.
        await browser.incoming.put({'type': 'websocket.receive', 'bytes': _audio()})
        seen['first_audio'] = await asyncio.wait_for(connection.recv(), 1)
        await browser.incoming.put({
            'type': 'websocket.receive',
            'text': json.dumps({'type': 'session.update', 'session': {'video_enabled': True}}),
        })
        seen['video_enable'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        await connection.send(json.dumps({
            'type': 'session.updated', 'epoch': 2, 'ready': False,
            'session': {'video_enabled': True, 'output_media': 'json'},
        }))
        for _ in range(100):
            if any(m.get('type') == 'session.updated' and m.get('epoch') == 2 for m in browser.sent):
                break
            await asyncio.sleep(0.01)
        await browser.incoming.put({'type': 'websocket.receive', 'bytes': _video()})
        seen['first_video'] = await asyncio.wait_for(connection.recv(), 1)
        await connection.send(json.dumps({
            'type': 'session.ready', 'epoch': 2, 'media_protocol': 'wmp2',
        }))
        seen['greeting'] = json.loads(await asyncio.wait_for(connection.recv(), 1))
        await connection.close()

    def fake_connect(url, **kwargs):
        seen['url'] = url
        seen['proxy'] = kwargs.get('proxy')
        return _InProcessConnect(handler)

    async def run():
        monkeypatch.setattr(rtc_omni, 'connect', fake_connect)
        await asyncio.wait_for(rtc_omni.serve(browser, live, lambda: None), 5)

    asyncio.run(run())
    assert seen['url'] == direct_url
    assert seen['proxy'] is None
    assert seen['init']['media_protocol'] == 'wmp2'
    assert seen['video_enable'] == {'type': 'session.update', 'session': {'video_enabled': True}}
    assert seen['greeting']['type'] == 'workflow.start'
    assert not any(m.get('type') == 'coffee.video.activate' for m in browser.sent)
    assert any(event.get('type') == 'coffee.upstream.opened'
               and event.get('direct_endpoint') == direct_url for event in logs)


def test_omni_ssl_context_loads_custom_ca_for_wss_only(monkeypatch):
    monkeypatch.delenv('COFFEE_OMNI_CA_CERT', raising=False)
    assert rtc_omni.omni_ssl_context('wss://36.103.198.225:20125/v1/realtime') is None
    called = {}
    monkeypatch.setenv('COFFEE_OMNI_CA_CERT', '/tmp/custom-ca.pem')
    monkeypatch.setattr(rtc_omni.ssl, 'create_default_context',
                        lambda *, cafile=None: called.setdefault('cafile', cafile))
    assert rtc_omni.omni_ssl_context('ws://36.103.198.225:20125/v1/realtime') is None
    assert rtc_omni.omni_ssl_context('wss://36.103.198.225:20125/v1/realtime') == '/tmp/custom-ca.pem'
    assert called['cafile'] == '/tmp/custom-ca.pem'

