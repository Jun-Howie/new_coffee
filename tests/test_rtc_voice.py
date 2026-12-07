"""Omni admission: public config, session defaults, and same-origin tickets."""
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from coffee_helper import rtc_voice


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
    for key in list(__import__('os').environ):
        if key.startswith('COFFEE_RTC_') or key.startswith('COFFEE_OMNI_'):
            monkeypatch.delenv(key, raising=False)
    with TestClient(server.app, base_url='https://app.example', headers={
            'Origin': 'https://app.example', 'X-CSRF-Token': 'test-csrf'}) as client:
        client.cookies.set('coffee_session', 'test-session')

        def start(transport='rtc', **extra):
            response = client.post('/api/live/start', json={
                'bean_id': 'ethiopia_74110', 'voice_transport': transport, **extra})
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
        'bean_id': 'ethiopia_74110', 'voice_transport': 'rtc'}).status_code == 503
    data, bridge = rtc_env.start('legacy')
    assert data['voice_transport'] == 'legacy' and 'rtc' not in data
    assert bridge.live.omni_voice is False and bridge.live.omni_stage is False


def test_start_defaults_to_omni(rtc_env):
    response = rtc_env.client.post('/api/live/start', json={'bean_id': 'ethiopia_74110'})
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
    assert issued.status_code == 200 and set(issued.json()) == {'client_secret'}
    assert bridge.last_seen == seen
    assert rtc_env.client.post(url, json={}).status_code == 400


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
        ws.send_json({'type': 'start', 'csrf': 'test-csrf', 'bean_id': 'ethiopia_74110', 'voice_transport': 'rtc'})
        error = ws.receive_json()
        assert error['type'] == 'error'
    assert not rtc_env.server.sessions and not rtc_env.server.socket_lives
