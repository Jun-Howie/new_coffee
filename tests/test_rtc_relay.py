"""Same-origin relay ownership, one-use handles, and bounded forwarding."""
import asyncio
import contextlib
import hashlib
import json
import time
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import HTTPException
from starlette.websockets import WebSocketDisconnect

from coffee_helper import rtc_relay, rtc_voice
from test_rtc_voice import rtc_env


@pytest.fixture
def relay_env(rtc_env):
    rtc_env.monkeypatch.setenv('COFFEE_RTC_TRANSPORT', 'websocket')
    rtc_env.monkeypatch.setenv('COFFEE_RTC_SAME_ORIGIN_RELAY', '1')
    return rtc_env


def issue(env, data, expires=120):
    import httpx
    env.provider(lambda request: httpx.Response(200, json={'client_secret': {
        'value': 'upstream-ephemeral-secret', 'expires_at': int(time.time()) + expires}}))
    result = env.client.post(f"/api/live/{data['session']}/rtc/token")
    assert result.status_code == 200, result.text
    return result.json()['client_secret']


class Upstream:
    def __init__(self):
        self.queue = asyncio.Queue()
        self.sent = []
        self.closed = False

    async def send(self, value):
        self.sent.append(value)
        await self.queue.put(value)

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.queue.get()

    async def close(self):
        self.closed = True


def mock_upstream(env, initial=None, fail=False):
    state = SimpleNamespace(urls=[], connections=[])
    @contextlib.asynccontextmanager
    async def connect(url):
        state.urls.append(url)
        if fail:
            raise RuntimeError('private upstream URL and secret must not be logged')
        upstream = Upstream(); state.connections.append(upstream)
        if initial is not None:
            await upstream.queue.put(initial)
        try:
            yield upstream
        finally:
            await upstream.close()
    env.monkeypatch.setattr(rtc_relay, 'open_upstream', connect)
    return state


def ws_url(data, token, origin='wss://app.example'):
    return f"{origin}/api/live/{data['session']}/rtc/ws?token={token}"


def headers(origin='https://app.example'):
    return {'Origin': origin, 'Cookie': 'coffee_session=test-session'}


@pytest.mark.parametrize('transport,flag,enabled', [
    ('webrtc', '1', False), ('websocket', '0', False), ('websocket', '1', True),
])
def test_relay_flag_only_applies_to_valid_websocket_config(rtc_env, transport, flag, enabled):
    rtc_env.monkeypatch.setenv('COFFEE_RTC_TRANSPORT', transport)
    rtc_env.monkeypatch.setenv('COFFEE_RTC_SAME_ORIGIN_RELAY', flag)
    value = rtc_env.client.get('/api/voice/config').json()['rtc']
    assert value.get('sameOriginRelay', False) is enabled


def test_handle_is_opaque_bounded_replaced_and_secret_only_in_memory(relay_env):
    data, bridge = relay_env.start()
    secret = issue(relay_env, data)
    pending = bridge.live.rtc_relay.pending
    assert secret['value'] != pending.secret and pending.secret == 'upstream-ephemeral-secret'
    assert pending.digest == hashlib.sha256(secret['value'].encode()).digest()
    assert not hasattr(pending, 'handle') and pending.secret not in repr(pending)
    assert time.time() < secret['expires_at'] <= int(time.time()) + 60
    second = issue(relay_env, data)
    assert second['value'] != secret['value']
    assert bridge.live.rtc_relay.pending.digest == hashlib.sha256(second['value'].encode()).digest()
    assert 'upstream-ephemeral-secret' not in json.dumps(second)


def test_forwarding_fixed_origin_and_one_use(relay_env):
    data, bridge = relay_env.start(); handle = issue(relay_env, data)['value']
    upstream = mock_upstream(relay_env)
    with relay_env.client.websocket_connect(ws_url(data, handle), headers=headers()) as ws:
        assert bridge.live.rtc_relay.active is not None and bridge.live.rtc_relay.pending is None
        ws.send_bytes(b'pcm'); assert ws.receive_bytes() == b'pcm'
        ws.send_text('{"type":"session.create"}')
        assert ws.receive_text() == '{"type":"session.create"}'
        blocked = relay_env.client.post(f"/api/live/{data['session']}/rtc/token")
        assert blocked.status_code == 409
    assert upstream.connections[0].closed and bridge.live.rtc_relay.active is None
    url = urlsplit(upstream.urls[0])
    assert (url.scheme, url.netloc, url.path) == ('wss', 'rtc.example', '/ws')
    assert parse_qs(url.query) == {'token': ['upstream-ephemeral-secret']}
    with pytest.raises(WebSocketDisconnect):
        with relay_env.client.websocket_connect(ws_url(data, handle), headers=headers()):
            pass
    assert len(upstream.urls) == 1


@pytest.mark.parametrize('case', ['origin', 'scheme', 'extra_query', 'duplicate_token', 'owner',
                                   'logged_out', 'lease', 'expired', 'other_session', 'epoch', 'disabled'])
def test_invalid_websocket_admission_never_calls_upstream(relay_env, case):
    data, bridge = relay_env.start(); handle = issue(relay_env, data)['value']
    upstream = mock_upstream(relay_env); url = ws_url(data, handle); request_headers = headers()
    if case == 'origin': request_headers = headers('https://evil.example')
    if case == 'scheme': request_headers = headers('http://app.example')
    if case == 'extra_query': url += '&endpoint=wss://evil.example'
    if case == 'duplicate_token': url += '&token=' + handle
    if case == 'owner': bridge.live.username = 'bob'
    if case == 'logged_out': relay_env.auth.user = None
    if case == 'lease': bridge.last_seen -= 46
    if case == 'expired': bridge.live.rtc_relay.pending.expires_at = int(time.time()) - 1
    if case == 'epoch': bridge.live.epoch += 1
    if case == 'disabled': relay_env.monkeypatch.setenv('COFFEE_RTC_SAME_ORIGIN_RELAY', '0')
    if case == 'other_session':
        other, _ = relay_env.start(); url = ws_url(other, handle)
    with pytest.raises(WebSocketDisconnect):
        with relay_env.client.websocket_connect(url, headers=request_headers):
            pass
    assert not upstream.urls


@pytest.mark.parametrize('host', ['localhost:18768', '127.0.0.1:18768', '[::1]:18768'])
def test_exact_loopback_http_origin_allowed(relay_env, host):
    data, _ = relay_env.start(); handle = issue(relay_env, data)['value']; upstream = mock_upstream(relay_env)
    with relay_env.client.websocket_connect(ws_url(data, handle, 'ws://' + host), headers=headers('http://' + host)) as ws:
        ws.send_text('hello'); assert ws.receive_text() == 'hello'
    assert len(upstream.urls) == 1


def test_non_loopback_http_not_allowed(relay_env):
    data, _ = relay_env.start(); handle = issue(relay_env, data)['value']; upstream = mock_upstream(relay_env)
    with pytest.raises(WebSocketDisconnect):
        with relay_env.client.websocket_connect(ws_url(data, handle, 'ws://app.example'), headers=headers('http://app.example')):
            pass
    assert not upstream.urls


@pytest.mark.parametrize('change', ['lease', 'auth', 'epoch', 'idle', 'lifetime'])
def test_active_connection_rechecks_and_closes_both(relay_env, change):
    data, bridge = relay_env.start(); handle = issue(relay_env, data)['value']; upstream = mock_upstream(relay_env)
    relay_env.monkeypatch.setattr(rtc_relay, 'CHECK_SECONDS', .005)
    with relay_env.client.websocket_connect(ws_url(data, handle), headers=headers()) as ws:
        ws.send_text('ready'); assert ws.receive_text() == 'ready'
        if change == 'lease': bridge.last_seen -= 46
        if change == 'auth': relay_env.auth.user = None
        if change == 'epoch': bridge.live.epoch += 1
        if change == 'idle': relay_env.monkeypatch.setattr(rtc_relay, 'IDLE_SECONDS', 0)
        if change == 'lifetime': relay_env.monkeypatch.setattr(rtc_relay, 'LIFETIME_SECONDS', 0)
        with pytest.raises(WebSocketDisconnect): ws.receive_text()
    assert upstream.connections[0].closed and bridge.live.rtc_relay.active is None


@pytest.mark.parametrize('binary', [True, False])
def test_client_frame_limits(relay_env, binary):
    data, _ = relay_env.start(); handle = issue(relay_env, data)['value']; upstream = mock_upstream(relay_env)
    with relay_env.client.websocket_connect(ws_url(data, handle), headers=headers()) as ws:
        if binary: ws.send_bytes(b'x' * (rtc_relay.MAX_BINARY + 1))
        else: ws.send_text('x' * (rtc_relay.MAX_TEXT + 1))
        with pytest.raises(WebSocketDisconnect) as exc: ws.receive_text()
        assert exc.value.code == 1009
    assert not upstream.connections[0].sent and upstream.connections[0].closed


def test_provider_failure_and_oversize_are_quiet(relay_env, caplog):
    data, _ = relay_env.start(); handle = issue(relay_env, data)['value']
    mock_upstream(relay_env, fail=True)
    with relay_env.client.websocket_connect(ws_url(data, handle), headers=headers()) as ws:
        with pytest.raises(WebSocketDisconnect): ws.receive_text()
    assert 'upstream-ephemeral-secret' not in caplog.text and 'private upstream' not in caplog.text
    handle = issue(relay_env, data)['value']
    upstream = mock_upstream(relay_env, initial='x' * (rtc_relay.MAX_TEXT + 1))
    with relay_env.client.websocket_connect(ws_url(data, handle), headers=headers()) as ws:
        with pytest.raises(WebSocketDisconnect) as exc: ws.receive_text()
        assert exc.value.code == 1009
    assert upstream.connections[0].closed


def test_connector_disables_redirect_proxy_and_preserves_tls():
    sentinel = RuntimeError('redirect')
    connector = rtc_relay.open_upstream('wss://rtc.example/ws?token=not-real')
    assert connector.process_redirect(sentinel) is sentinel
    assert connector.proxy is None
    context = connector.create_connection_kwargs['ssl']
    assert context.check_hostname and context.verify_mode == __import__('ssl').CERT_REQUIRED
    assert rtc_relay.QUIET_LOGGER.disabled


def test_stopping_live_closes_active_relay(relay_env):
    data, bridge = relay_env.start(); handle = issue(relay_env, data)['value']; upstream = mock_upstream(relay_env)
    with relay_env.client.websocket_connect(ws_url(data, handle), headers=headers()) as ws:
        ws.send_text('ready'); assert ws.receive_text() == 'ready'
        response = relay_env.client.delete('/api/live/' + data['session'])
        assert response.status_code == 200
        with pytest.raises(WebSocketDisconnect): ws.receive_text()
    assert upstream.connections[0].closed and bridge.live.rtc_relay.active is None
    assert bridge.live.rtc_relay.pending is None


def test_overlapping_token_mints_are_rejected(relay_env):
    _, bridge = relay_env.start()
    async def run():
        began, release = asyncio.Event(), asyncio.Event()
        async def ticket(check):
            began.set(); await release.wait(); check()
            return {'client_secret': {'value': 'provider-short', 'expires_at': int(time.time()) + 120}}
        relay_env.monkeypatch.setattr(rtc_voice, 'issue_token', ticket)
        task = asyncio.create_task(rtc_relay.issue_handle(bridge.live, lambda: None))
        await began.wait()
        with pytest.raises(HTTPException) as exc:
            await rtc_relay.issue_handle(bridge.live, lambda: None)
        assert exc.value.status_code == 409
        release.set(); result = await task
        assert bridge.live.rtc_relay.pending is not None
        assert not bridge.live.rtc_relay.minting
        assert result['client_secret']['value'] != 'provider-short'
    relay_env.client.portal.call(run)
