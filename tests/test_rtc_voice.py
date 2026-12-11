"""Omni admission: public config, session defaults, and same-origin tickets."""
import json
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from coffee_helper import omni_platform, rtc_voice


@pytest.fixture
def rtc_env(tmp_path, monkeypatch):
    from coffee_helper import config, server
    monkeypatch.setattr(config, 'ROOT', tmp_path)
    monkeypatch.setattr(server, 'ROOT', tmp_path)
    monkeypatch.setattr(server, 'http_lives', {})
    monkeypatch.setattr(server, 'socket_lives', {})
    monkeypatch.setattr(server, 'sessions', set())
    user = {'username': 'alice', 'csrf': 'test-csrf'}
    auth = SimpleNamespace(user=user)
    auth.identify = lambda value: auth.user if value == 'test-session' else None
    monkeypatch.setattr(server, 'auth', auth)
    async def ticket():
        return omni_platform.EphemeralTicket(
            session_id='platform-session', value='upstream-once-secret',
            expires_at=int(time.time())+300)
    monkeypatch.setattr(server.omni_platform, 'fetch_client_secret', ticket)
    for key in list(__import__('os').environ):
        if key.startswith('COFFEE_RTC_') or key.startswith('COFFEE_OMNI_'):
            monkeypatch.delenv(key, raising=False)
    with TestClient(server.app, base_url='https://app.example', headers={
            'Origin': 'https://app.example', 'X-CSRF-Token': 'test-csrf'}) as client:
        client.cookies.set('coffee_session', 'test-session')

        def start(transport='rtc', **extra):
            response = client.post('/api/live/start', json={
                'bean_id': 'ethiopia_bensa_washed_74158', 'voice_transport': transport, **extra})
            assert response.status_code == 200, response.text
            data = response.json()
            return data, server.http_lives[data['session']]

        yield SimpleNamespace(client=client, server=server, auth=auth, start=start,
                              monkeypatch=monkeypatch, tmp=tmp_path)


def test_public_config_and_csp_are_omni_and_secret_free(rtc_env):
    r = rtc_env.client.get('/api/voice/config')
    assert r.json()['rtc'] == {
        'enabled': True, 'endpoint': rtc_voice.OMNI_RELAY_ORIGIN,
        'protocolId': rtc_voice.PROTOCOL_ID, 'transport': 'websocket', 'provider': 'omni',
        'lipSync': True, 'sameOriginRelay': True, 'voiceBeanSelection': True}
    assert 'sk-' not in r.text
    csp = r.headers['content-security-policy']
    assert "script-src 'self'" in csp and 'blob:' not in csp.split('script-src', 1)[1].split(';', 1)[0]
    assert 'https://localhost' not in csp and 'wss://localhost' not in csp
    assert 'wss://app.example' in csp and '*' not in csp
    assert 'microphone=(self)' in r.headers['permissions-policy']


@pytest.mark.parametrize('value', ['off', 'none', 'disabled', 'OFF'])
def test_explicit_disable_hides_realtime_voice(rtc_env, value):
    rtc_env.monkeypatch.setenv('COFFEE_RTC_PROVIDER', value)
    assert rtc_voice.configuration() is None
    assert 'rtc' not in rtc_env.client.get('/api/voice/config').json()
    assert rtc_env.client.post('/api/live/start', json={
        'bean_id': 'ethiopia_bensa_washed_74158', 'voice_transport': 'rtc'}).status_code == 503
    data, bridge = rtc_env.start('legacy')
    assert data['voice_transport'] == 'legacy' and 'rtc' not in data
    assert bridge.live.omni_voice is False and bridge.live.omni_stage is False


def test_start_defaults_to_omni(rtc_env):
    response = rtc_env.client.post('/api/live/start', json={'bean_id': 'ethiopia_bensa_washed_74158'})
    assert response.status_code == 200, response.text
    data = response.json()
    live = rtc_env.server.http_lives[data['session']].live
    assert data['voice_transport'] == 'rtc'
    assert live.omni_voice and live.omni_video and live.omni_stage
    assert data['rtc'] == {'sessionConfig': {'videoEnabled': True}, 'mode': 'omni',
                           'opening': live.bean_opening}
    assert 'attacker' not in json.dumps(rtc_env.start(model='attacker', sessionConfig={'evil': True})[0])


def test_token_is_a_local_handle_and_rejects_a_body(rtc_env):
    data, bridge = rtc_env.start()
    seen = bridge.last_seen
    url = f"/api/live/{data['session']}/rtc/token"
    issued = rtc_env.client.post(url)
    assert issued.status_code == 200 and set(issued.json()) == {'client_secret', 'session_id'}
    assert issued.json()['session_id'] == 'platform-session'
    assert issued.headers['cache-control'] == 'no-store'
    handle = issued.json()['client_secret']['value']
    pending = bridge.live.rtc_relay.pending
    assert handle != 'upstream-once-secret'
    assert pending.secret == 'upstream-once-secret'
    assert pending.session_id == 'platform-session'
    assert pending.endpoint == omni_platform.WEBSOCKET_URL
    assert pending.provider == 'omni-platform'
    assert 'upstream-once-secret' not in issued.text
    assert bridge.last_seen == seen
    assert rtc_env.client.post(url, json={}).status_code == 400


@pytest.mark.parametrize(('failure','status'), [
    (omni_platform.TicketError(status=402, code='api_key_quota_exhausted', retryable=False), 402),
    (omni_platform.TicketError(status=401, code='invalid_api_key', retryable=False), 503),
    (omni_platform.TicketError(status=503, code='dependency_unavailable', retryable=True), 503),
    (omni_platform.TicketError(status=429, code='rate_limited', retryable=False), 429),
    (omni_platform.TicketError(status=502, code='invalid_ticket_response', retryable=False), 502),
])
def test_token_maps_platform_failure_without_leaking_code(rtc_env, failure, status):
    data, bridge = rtc_env.start()
    async def fail():
        raise failure
    rtc_env.monkeypatch.setattr(rtc_env.server.omni_platform, 'fetch_client_secret', fail)
    response = rtc_env.client.post(f"/api/live/{data['session']}/rtc/token")
    assert response.status_code == status
    assert failure.code not in response.text
    if status == 429:
        assert response.headers['retry-after'] == '5'
    assert bridge.live.rtc_relay.pending is None
    assert bridge.live.rtc_relay.minting is False


def test_token_rejects_parallel_mint(rtc_env):
    data, bridge = rtc_env.start()
    bridge.live.rtc_relay.minting = True
    response = rtc_env.client.post(f"/api/live/{data['session']}/rtc/token")
    assert response.status_code == 409
    assert bridge.live.rtc_relay.pending is None


def test_token_does_not_replace_an_unconsumed_platform_ticket(rtc_env):
    data, bridge = rtc_env.start()
    calls = 0

    async def ticket():
        nonlocal calls
        calls += 1
        return omni_platform.EphemeralTicket(
            session_id=f'platform-{calls}', value=f'upstream-secret-{calls}',
            expires_at=int(time.time())+300)

    rtc_env.monkeypatch.setattr(rtc_env.server.omni_platform, 'fetch_client_secret', ticket)
    url = f"/api/live/{data['session']}/rtc/token"
    first = rtc_env.client.post(url)
    pending = bridge.live.rtc_relay.pending
    second = rtc_env.client.post(url)

    assert first.status_code == 200
    assert second.status_code == 409
    assert calls == 1
    assert bridge.live.rtc_relay.pending is pending
    assert pending.secret == 'upstream-secret-1'
    assert 'upstream-secret-1' not in first.text + second.text


def test_token_replaces_only_an_expired_pending_ticket(rtc_env):
    data, bridge = rtc_env.start()
    calls = 0

    async def ticket():
        nonlocal calls
        calls += 1
        return omni_platform.EphemeralTicket(
            session_id=f'platform-{calls}', value=f'upstream-secret-{calls}',
            expires_at=int(time.time())+300)

    rtc_env.monkeypatch.setattr(rtc_env.server.omni_platform, 'fetch_client_secret', ticket)
    url = f"/api/live/{data['session']}/rtc/token"
    first = rtc_env.client.post(url)
    old_handle = first.json()['client_secret']['value']
    old_pending = bridge.live.rtc_relay.pending
    old_pending.expires_at = int(time.time()) - 1
    old_pending.deadline = time.monotonic() - 1

    second = rtc_env.client.post(url)
    replacement = bridge.live.rtc_relay.pending

    assert first.status_code == second.status_code == 200
    assert calls == 2
    assert replacement is not old_pending
    assert replacement.secret == 'upstream-secret-2'
    assert second.json()['client_secret']['value'] != old_handle
    assert 'upstream-secret-1' not in second.text
    assert 'upstream-secret-2' not in second.text


def test_token_discards_ticket_if_epoch_changes_while_minting(rtc_env):
    data, bridge = rtc_env.start()
    async def change_epoch():
        bridge.live.epoch += 1
        return omni_platform.EphemeralTicket(
            session_id='stale', value='discard-this-ticket',
            expires_at=int(time.time())+300)
    rtc_env.monkeypatch.setattr(rtc_env.server.omni_platform, 'fetch_client_secret', change_epoch)
    response = rtc_env.client.post(f"/api/live/{data['session']}/rtc/token")
    assert response.status_code == 409
    assert 'discard-this-ticket' not in response.text
    assert bridge.live.rtc_relay.pending is None
    assert bridge.live.rtc_relay.minting is False


def test_token_requires_csrf(rtc_env):
    data, _ = rtc_env.start()
    url = f"/api/live/{data['session']}/rtc/token"
    assert rtc_env.client.post(url, headers={'X-CSRF-Token': 'wrong'}).status_code == 403


@pytest.mark.parametrize('route,method', [('token', 'post'), ('observation', 'get')])
@pytest.mark.parametrize('state', ['wrong_owner', 'expired', 'closed', 'inactive', 'detached', 'logged_out'])
def test_rtc_owner_and_expiry_without_renewal(rtc_env, route, method, state):
    data, bridge = rtc_env.start()
    seen = bridge.last_seen
    if state == 'wrong_owner':
        bridge.live.username = 'other'
    if state == 'expired':
        bridge.last_seen -= 46
        seen = bridge.last_seen
    if state == 'closed':
        bridge.closed = True
    if state == 'inactive':
        bridge.live.active = False
    if state == 'detached':
        bridge.live.ws = None
    if state == 'logged_out':
        rtc_env.auth.user = None
    response = getattr(rtc_env.client, method)(f"/api/live/{data['session']}/rtc/{route}")
    assert response.status_code == (401 if state == 'logged_out' else 404)
    assert bridge.last_seen == seen
    bridge.closed = False


def test_observation_reads_omni_stage_without_mutating_the_coach(rtc_env):
    data, bridge = rtc_env.start()
    before = repr(vars(bridge.live.coach))
    seen = bridge.last_seen
    value = rtc_env.client.get(f"/api/live/{data['session']}/rtc/observation").json()
    assert value['phase'] == 'acquire' and value['visual_available'] is True
    assert value['fresh'] is False and value['observation'] is None
    assert repr(vars(bridge.live.coach)) == before and bridge.last_seen == seen


def test_websocket_rejects_rtc_before_creating_partial_session(rtc_env):
    with rtc_env.client.websocket_connect('wss://app.example/ws', headers={
            'Origin': 'https://app.example', 'Cookie': 'coffee_session=test-session'}) as ws:
        ws.send_json({'type': 'start', 'csrf': 'test-csrf', 'bean_id': 'ethiopia_bensa_washed_74158', 'voice_transport': 'rtc'})
        error = ws.receive_json()
        assert error['type'] == 'error'
    assert not rtc_env.server.sessions and not rtc_env.server.socket_lives
