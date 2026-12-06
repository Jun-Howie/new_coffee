"""RTC admission and read-only observation regressions; all providers are mocked."""
import asyncio
import json
import time
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from coffee_helper import rtc_voice
from coffee_helper.domain import Observation, Phase


@pytest.fixture
def rtc_env(tmp_path, monkeypatch):
    from coffee_helper import config, speech, server
    monkeypatch.setattr(config, 'ROOT', tmp_path)
    monkeypatch.setattr(speech, 'ROOT', tmp_path)
    monkeypatch.setattr(server, 'ROOT', tmp_path)
    monkeypatch.setattr(server, 'http_lives', {})
    monkeypatch.setattr(server, 'socket_lives', {})
    monkeypatch.setattr(server, 'sessions', set())
    user = {'username': 'alice', 'csrf': 'test-csrf'}
    auth = SimpleNamespace(user=user)
    auth.identify = lambda value: auth.user if value == 'test-session' else None
    monkeypatch.setattr(server, 'auth', auth)
    for key in list(__import__('os').environ):
        if key.startswith('COFFEE_RTC_'):
            monkeypatch.delenv(key)
    monkeypatch.setenv('COFFEE_RTC_ENDPOINT', 'https://rtc.example')
    monkeypatch.setenv('COFFEE_RTC_GATEWAY_URL', 'https://gateway.example')
    monkeypatch.setenv('COFFEE_RTC_API_KEY', 'sk-server-private-not-public')
    monkeypatch.setenv('COFFEE_RTC_MODEL', 'approved-model')
    monkeypatch.setenv('COFFEE_RTC_SCOPE', 'webrtc:session')
    monkeypatch.setenv('COFFEE_ASR_URL', 'http://asr.invalid')
    real_client = httpx.AsyncClient
    with TestClient(server.app, base_url='https://app.example', headers={
            'Origin': 'https://app.example', 'X-CSRF-Token': 'test-csrf'}) as client:
        client.cookies.set('coffee_session', 'test-session')
        def start(transport='rtc', **extra):
            response = client.post('/api/live/start', json={'bean_id': 'ethiopia_74110', 'voice_transport': transport, **extra})
            assert response.status_code == 200, response.text
            data = response.json()
            return data, server.http_lives[data['session']]
        def provider(handler):
            monkeypatch.setattr(rtc_voice.httpx, 'AsyncClient', lambda **kwargs:
                real_client(transport=httpx.MockTransport(handler), **kwargs))
        yield SimpleNamespace(client=client, server=server, auth=auth, start=start,
                              provider=provider, monkeypatch=monkeypatch, tmp=tmp_path)


def test_public_config_and_csp_are_exact_and_secret_free(rtc_env):
    r = rtc_env.client.get('/api/voice/config')
    assert r.json()['rtc'] == {'enabled': True, 'endpoint': 'https://rtc.example',
                              'protocolId': rtc_voice.PROTOCOL_ID, 'transport': 'webrtc'}
    assert 'sk-server' not in r.text and 'approved-model' not in r.text
    csp = r.headers['content-security-policy']
    assert 'https://rtc.example wss://rtc.example' in csp and 'gateway.example' not in csp
    assert '*' not in csp
    assert 'microphone=(self)' in r.headers['permissions-policy']


@pytest.mark.parametrize('key,value', [
    ('COFFEE_RTC_ENDPOINT', ''), ('COFFEE_RTC_ENDPOINT', 'http://rtc.example'),
    ('COFFEE_RTC_ENDPOINT', 'https://user:secret@rtc.example'),
    ('COFFEE_RTC_ENDPOINT', 'https://rtc.example/untrusted'),
    ('COFFEE_RTC_GATEWAY_URL', 'http://gateway.example'), ('COFFEE_RTC_API_KEY', ''),
    ('COFFEE_RTC_TRANSPORT', 'unknown'), ('COFFEE_RTC_TRANSPORT', ''),
])
def test_incomplete_or_unsafe_config_stays_legacy(rtc_env, key, value):
    rtc_env.monkeypatch.setenv(key, value)
    assert 'rtc' not in rtc_env.client.get('/api/voice/config').json()
    assert rtc_env.client.post('/api/live/start', json={'bean_id': 'ethiopia_74110', 'voice_transport': 'rtc'}).status_code == 503
    data, _ = rtc_env.start('legacy')
    assert data['voice_transport'] == 'legacy' and 'rtc' not in data


def test_start_defaults_legacy_and_ignores_client_upstream_settings(rtc_env):
    r = rtc_env.client.post('/api/live/start', json={'bean_id': 'ethiopia_74110'})
    assert r.json()['voice_transport'] == 'legacy'
    data, _ = rtc_env.start(model='attacker', sessionConfig={'evil': True})
    settings = data['rtc']['sessionConfig']
    tool = settings['mcp_servers'][0]
    assert tool == {'server_id': 'coffee_vision', 'namespace': 'coffee_vision', 'transport': 'client',
                    'target': {'transport': 'streamable_http', 'url':
                               'https://app.example/api/live/' + data['session'] + '/rtc/observation'},
                    'include_tools': ['judge_brew_step'], 'request_timeout': 3}
    assert '不能' in settings['llm']['dialogue_principles']
    assert 'attacker' not in json.dumps(data) and 'evil' not in json.dumps(data)


def test_protected_key_file_required(rtc_env):
    p = rtc_env.tmp / 'key'; p.write_text('private-file-key'); p.chmod(0o644)
    rtc_env.monkeypatch.setenv('COFFEE_RTC_API_KEY_FILE', str(p))
    assert rtc_voice.configuration() is None
    p.chmod(0o600)
    assert rtc_voice.configuration().key == 'private-file-key'
    link = rtc_env.tmp / 'link'; link.symlink_to(p)
    rtc_env.monkeypatch.setenv('COFFEE_RTC_API_KEY_FILE', str(link))
    assert rtc_voice.configuration() is None


@pytest.mark.parametrize('transport', ['webrtc', 'websocket'])
def test_token_only_fixed_provider_payload_and_no_lease_renewal(rtc_env, transport):
    rtc_env.monkeypatch.setenv('COFFEE_RTC_TRANSPORT', transport)
    assert rtc_env.client.get('/api/voice/config').json()['rtc']['transport'] == transport
    data, bridge = rtc_env.start(); seen = bridge.last_seen; calls = []
    def provider(request):
        calls.append(request)
        assert str(request.url) == 'https://gateway.example/v1/realtime/sessions'
        assert request.headers['Authorization'] == 'Bearer sk-server-private-not-public'
        assert json.loads(request.content) == {'model': 'approved-model', 'scope': 'webrtc:session'}
        return httpx.Response(200, json={'client_secret': {'value': 'short-session-secret',
                                   'expires_at': int(time.time()) + 120}, 'api_key': 'do-not-expose'})
    rtc_env.provider(provider)
    r = rtc_env.client.post(f"/api/live/{data['session']}/rtc/token")
    assert r.status_code == 200 and set(r.json()) == {'client_secret'}
    assert 'do-not-expose' not in r.text and 'sk-server' not in r.text
    assert bridge.last_seen == seen and len(calls) == 1
    r = rtc_env.client.post(f"/api/live/{data['session']}/rtc/token", json={})
    assert r.status_code == 400 and len(calls) == 1


@pytest.mark.parametrize('body', [
    {'client_secret': {'value': 'sk-long-secret', 'expires_at': 1}},
    {'client_secret': {'value': 'sk-server-private-not-public', 'expires_at': 1}},
    {'client_secret': {'value': 'short', 'expires_at': True}},
    {'client_secret': {'value': 'short', 'expires_at': 1}},
    {'client_secret': {'value': 'short', 'expires_at': 9999999999}},
    {'client_secret': {'value': ' short ', 'expires_at': 9999999999}},
    {'unknown': 'sensitive provider payload'},
])
def test_token_invalid_provider_is_generic(rtc_env, body):
    data, _ = rtc_env.start()
    rtc_env.provider(lambda request: httpx.Response(200, json=body))
    r = rtc_env.client.post(f"/api/live/{data['session']}/rtc/token")
    assert r.status_code == 502 and 'short' not in r.text and 'sensitive' not in r.text


@pytest.mark.parametrize('status', [302, 401, 500])
def test_token_redirects_and_failures_not_forwarded(rtc_env, status):
    data, _ = rtc_env.start(); calls = []
    def provider(request):
        calls.append(request)
        return httpx.Response(status, headers={'Location': 'https://evil.example'}, text='private')
    rtc_env.provider(provider)
    r = rtc_env.client.post(f"/api/live/{data['session']}/rtc/token")
    assert r.status_code == 502 and len(calls) == 1 and 'private' not in r.text


@pytest.mark.parametrize('route,method', [('token', 'post'), ('observation', 'get')])
@pytest.mark.parametrize('state', ['wrong_owner', 'expired', 'closed', 'inactive', 'detached', 'logged_out'])
def test_rtc_owner_and_expiry_without_renewal(rtc_env, route, method, state):
    data, bridge = rtc_env.start(); seen = bridge.last_seen
    if state == 'wrong_owner': bridge.live.username = 'other'
    if state == 'expired': bridge.last_seen -= 46; seen = bridge.last_seen
    if state == 'closed': bridge.closed = True
    if state == 'inactive': bridge.live.active = False
    if state == 'detached': bridge.live.ws = None
    if state == 'logged_out': rtc_env.auth.user = None
    r = getattr(rtc_env.client, method)(f"/api/live/{data['session']}/rtc/{route}")
    assert r.status_code == (401 if state == 'logged_out' else 404)
    assert bridge.last_seen == seen
    # Let lifespan perform normal cleanup even for simulated closed bridges.
    bridge.closed = False


def test_token_csrf_and_post_await_ownership_recheck(rtc_env):
    data, bridge = rtc_env.start(); url = f"/api/live/{data['session']}/rtc/token"
    assert rtc_env.client.post(url, headers={'X-CSRF-Token': 'wrong'}).status_code == 403
    def provider(request):
        bridge.live.active = False
        return httpx.Response(200, json={'client_secret': {'value': 'ephemeral', 'expires_at': int(time.time()) + 60}})
    rtc_env.provider(provider)
    r = rtc_env.client.post(url)
    assert r.status_code == 404 and 'ephemeral' not in r.text


def test_rtc_suppresses_both_local_speakers_and_keeps_state(rtc_env):
    _, bridge = rtc_env.start(); live = bridge.live; calls = []
    async def unexpected(*args, **kwargs):
        calls.append(True); raise AssertionError('local speech on RTC session')
    rtc_env.monkeypatch.setattr(live.speech, 'synthesize', unexpected)
    async def run():
        await live.speak(SimpleNamespace())
        await live.speak_proactive(SimpleNamespace())
        live.coach.start(0)
        await live.publish()
    rtc_env.client.portal.call(run)
    assert not calls and not live.audio_tasks
    assert bridge.latest_state['type'] == 'state'
    assert all(x.get('type') != 'speech' and x.get('event', {}).get('kind') != 'speech' for x in bridge.pending)
    r = rtc_env.client.post(f'/api/live/{live.id}/voice', content=b'audio', headers={'Content-Type': 'audio/webm'})
    assert r.status_code == 409


def test_observation_only_accepted_whitelist_no_mutation(rtc_env):
    data, bridge = rtc_env.start(); live = bridge.live
    url = f"/api/live/{data['session']}/rtc/observation"
    assert rtc_env.client.get(url).json()['status'] == 'unknown'
    obs = Observation(1, visible='clear', apparatus='bare_dripper', evidence='PRIVATE raw inference text',
                      objects={'dripper': 'present', 'arbitrary': 'PRIVATE'})
    live.rtc_observation.record(live, obs)
    assert live.rtc_observation.revision == 0
    live.coach.observe(obs, 1); live.rtc_observation.record(live, obs)
    before = repr(vars(live.coach)); seen = bridge.last_seen
    r = rtc_env.client.get(url)
    assert r.status_code == 200 and r.json()['fresh']
    assert r.json()['observation']['objects']['dripper'] == 'present'
    assert 'PRIVATE' not in r.text and 'evidence' not in r.text
    assert repr(vars(live.coach)) == before and bridge.last_seen == seen
    assert live.rtc_observation.revision == 1


@pytest.mark.parametrize('change', ['age', 'phase', 'epoch', 'history', 'resume', 'clock_gap'])
def test_observation_staleness_never_relabels_old_evidence(rtc_env, change):
    data, bridge = rtc_env.start(); live = bridge.live
    obs = Observation(1, visible='clear'); live.coach.observe(obs, 1); live.rtc_observation.record(live, obs)
    if change == 'age': live.rtc_observation.latest['received'] -= 9
    if change == 'phase': live.coach.phase = Phase.GROUNDS
    if change == 'epoch': live.epoch += 1
    if change == 'history': live.coach.history.clear()
    if change == 'resume': live.resume_needs_confirmation = True
    if change == 'clock_gap': live.coach.transport_stale = True
    value = rtc_env.client.get(f"/api/live/{data['session']}/rtc/observation").json()
    assert not value['fresh'] and value['status'] == 'stale' and value['observation'] is None


@pytest.mark.parametrize('origin', [
    "https://rtc.example';script-src", 'https://rtc.example;img-src',
    'https://rtc.example\\other', 'https://rtc.example:0', 'https://rtc.example:99999',
])
def test_invalid_origin_cannot_inject_csp(rtc_env, origin):
    rtc_env.monkeypatch.setenv('COFFEE_RTC_ENDPOINT', origin)
    r = rtc_env.client.get('/api/voice/config')
    assert 'rtc' not in r.json() and origin not in r.headers['content-security-policy']


@pytest.mark.parametrize('value', ['sk-looks-long-lived', 'sk_key', 'sk-server-private-not-public',
                                   'prefix-sk-server-private-not-public-suffix', ' '])
def test_reject_long_secret_even_with_short_expiry(rtc_env, value):
    data, _ = rtc_env.start()
    rtc_env.provider(lambda request: httpx.Response(200, json={'client_secret': {
        'value': value, 'expires_at': int(time.time()) + 120}}))
    r = rtc_env.client.post(f"/api/live/{data['session']}/rtc/token")
    assert r.status_code == 502
    if value.strip():
        assert value.strip() not in r.text


def test_provider_response_is_bounded(rtc_env):
    data, _ = rtc_env.start()
    rtc_env.provider(lambda request: httpx.Response(200, content=b'x' * 20000))
    assert rtc_env.client.post(f"/api/live/{data['session']}/rtc/token").status_code == 502


def test_old_phase_visual_work_is_not_advertised_as_current(rtc_env):
    from coffee_helper.vision import Frame
    _, bridge = rtc_env.start(); live = bridge.live
    live.coach.clock = 1
    live.frames.append(Frame(1, b'not-decoded-by-mock'))
    done = asyncio.Event()
    async def decide(*args, **kwargs):
        live.coach.phase = Phase.GROUNDS
        return Observation(1, visible='clear'), False
    async def published():
        done.set()
    rtc_env.monkeypatch.setattr(live.vision, 'decide', decide)
    rtc_env.monkeypatch.setattr(live, 'publish', published)
    async def run():
        live.signal.set()
        await asyncio.wait_for(done.wait(), 1)
        assert live.stats['inferences'] == 1
        assert live.rtc_observation.revision == 0
    rtc_env.client.portal.call(run)


def test_websocket_rejects_rtc_before_creating_partial_session(rtc_env):
    with rtc_env.client.websocket_connect('wss://app.example/ws', headers={
            'Origin': 'https://app.example', 'Cookie': 'coffee_session=test-session'}) as ws:
        ws.send_json({'type': 'start', 'csrf': 'test-csrf', 'bean_id': 'ethiopia_74110', 'voice_transport': 'rtc'})
        error = ws.receive_json()
        assert error['type'] == 'error'
    assert not rtc_env.server.sessions and not rtc_env.server.socket_lives


@pytest.mark.parametrize('source_clock', [9., 10.])
def test_source_clock_expiry_without_wall_time_elapsed(rtc_env, source_clock):
    _, bridge = rtc_env.start(); live = bridge.live
    rtc_env.monkeypatch.setattr(rtc_voice, 'time', SimpleNamespace(
        monotonic=lambda: 20., time=lambda: 1000.))
    observation = Observation(1, visible='clear')
    live.coach.observe(observation, 1)
    live.rtc_observation.record(live, observation)
    fresh = live.rtc_observation.read(live)
    assert fresh['fresh'] and fresh['age_seconds'] == 0
    assert fresh['observed_at'] == 1000.  # Acceptance wall time, not source t=1.
    live.coach.clock = source_clock
    before = repr(vars(live.coach))
    stale = live.rtc_observation.read(live)
    assert stale['status'] == 'stale' and not stale['fresh'] and stale['observation'] is None
    assert stale['age_seconds'] == 0 and stale['observed_at'] == fresh['observed_at']
    assert set(stale) == set(fresh) and repr(vars(live.coach)) == before
