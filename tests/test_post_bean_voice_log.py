"""Unified voice-session logging across bean selection, brewing, hold reasons, and playback."""
import json

from coffee_helper.domain import Observation
from coffee_helper.rtc_openplatform import Adapter
from coffee_helper.rtc_relay import audit_bean_transcript, audit_voice_utterance
from test_core import app_env


def setup_rtc_experience(app_env, monkeypatch):
    client, login, server, tmp_path = app_env
    key_file = tmp_path / 'rtc.key'
    key_file.write_text('secret-rtc-key\n')
    key_file.chmod(0o600)
    monkeypatch.setenv('COFFEE_RTC_PROVIDER', 'openplatform')
    monkeypatch.setenv('COFFEE_RTC_TRANSPORT', 'websocket')
    monkeypatch.setenv('COFFEE_RTC_SAME_ORIGIN_RELAY', '1')
    monkeypatch.setenv('COFFEE_RTC_ENDPOINT', 'https://rtc.example')
    monkeypatch.setenv('COFFEE_RTC_GATEWAY_URL', 'https://rtc.example')
    monkeypatch.setenv('COFFEE_RTC_API_KEY_FILE', str(key_file))
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'https://app.example')
    login()
    return client, server


def test_post_bean_selection_logs_transcripts_visual_holds_and_playbacks(app_env, monkeypatch):
    client, server = setup_rtc_experience(app_env, monkeypatch)
    started = client.post('/api/live/start', json={
        'experience': True, 'voice_transport': 'rtc', 'pours': 2, 'source': 'camera',
    })
    assert started.status_code == 200, started.text
    session = started.json()['session']
    bridge = server.http_lives[session]
    live = bridge.live

    adapter = Adapter(
        f'https://testserver/api/live/{session}/rtc/observation',
        on_transcript=lambda text: (audit_bean_transcript(live, text),
                                    audit_voice_utterance(live, 'user', text)),
        on_assistant=lambda text: audit_voice_utterance(live, 'assistant', text),
    )

    # 1. Pre-selection user & assistant utterances via relay adapter + model callback
    adapter.chat([{'role': 'user', 'content': '我想喝云南这支。'}])
    adapter.flush()
    binding = server.rtc_model.binding(live)
    callback = client.post(
        f'/internal/rtc-model/{session}/v1/chat/completions',
        headers={'Authorization': 'Bearer ' + binding['api_key']},
        json={'model': binding['model'], 'stream': False,
              'messages': [{'role': 'user', 'content': '<user_speech>我想喝云南这支。</user_speech>'}]},
    )
    assert callback.status_code == 200
    assert not live.choosing_bean and live.selected_bean['id'] == 'yunnan_catimor'

    polled = client.get(f'/api/live/{session}/poll').json()['messages']
    selected_msg = next(m for m in polled if m['type'] == 'bean_selected')
    assert selected_msg == {'type': 'bean_selected', 'bean': live.selected_bean,
                            'source': 'voice', 'opening': live.bean_opening}
    state_msg = next(m for m in polled if m['type'] == 'state')
    assert state_msg['state']['bean_selection_source'] == 'voice'

    # 2. Post-selection brewing visual observation + progress cue
    assert client.post(f'/api/live/{session}/push', json={
        'sequence': 1, 'messages': [{'kind': 'text', 'value': {'type': 'clock', 't': 1.0}}],
    }).status_code == 200
    for t in (1.2, 1.8):
        obs = Observation(t, visible='clear', apparatus='carafe', objects={'carafe': 'present', 'dripper': 'absent'})
        live.coach.observe(obs, t)
        live.rtc_observation.record(live, obs)
    state_msgs = client.post(f'/api/live/{session}/push', json={
        'sequence': 2, 'messages': [{'kind': 'text', 'value': {'type': 'clock', 't': 2.0}}],
    })
    assert state_msgs.status_code == 200
    progress_id = next(k for k in live.rtc_progress_versions if k.startswith('progress:'))

    # 3. Post-selection user & assistant speech still recorded after choosing_bean=False
    adapter.chat([{'role': 'assistant', 'content': live.bean_opening}])
    adapter.flush()
    adapter.chat([{'role': 'user', 'content': '滤杯我已经放好了，下一步做什么？'}])
    adapter.flush()

    followup = client.post(
        f'/internal/rtc-model/{session}/v1/chat/completions',
        headers={'Authorization': 'Bearer ' + binding['api_key']},
        json={'model': binding['model'], 'stream': False,
              'messages': [{'role': 'user', 'content': '<user_speech>下一步做什么？</user_speech>'}]},
    )
    assert followup.status_code == 200

    # 4. Progress hold reason, coverage/submission timings, and speaker playback receipts
    push_receipts = client.post(f'/api/live/{session}/push', json={
        'sequence': 3,
        'messages': [
            {'kind': 'text', 'value': {
                'type': 'rtc_progress_receipt', 'id': progress_id, 'stage': 'queued',
            }},
            {'kind': 'text', 'value': {
                'type': 'rtc_progress_receipt', 'id': progress_id, 'stage': 'held',
                'reason': 'awaiting_bean_reply', 'ai_status': '动作中',
            }},
            {'kind': 'text', 'value': {
                'type': 'rtc_progress_receipt', 'id': progress_id, 'stage': 'submitted',
                'turn': 1, 'source': 'proactive', 'attempt': 1,
                'reason': 'unheard_bean_opening', 'wait_to_submit_ms': 820,
            }},
            {'kind': 'text', 'value': {
                'type': 'rtc_progress_receipt', 'id': progress_id, 'stage': 'playing',
                'turn': 1, 'source': 'proactive', 'attempt': 1,
                'submit_to_play_ms': 410, 'wait_to_play_ms': 1230,
            }},
            {'kind': 'text', 'value': {
                'type': 'rtc_playback', 'state': 'start', 'playback_id': 'pb-1',
                'utterance_kind': 'guidance', 'text': '把分享壶放稳，再把滤杯架到壶口。',
            }},
            {'kind': 'text', 'value': {
                'type': 'rtc_playback', 'state': 'end', 'playback_id': 'pb-1',
                'utterance_kind': 'guidance', 'reason': 'completed', 'position_ms': 3150,
                'text': '把分享壶放稳，再把滤杯架到壶口。',
            }},
        ],
    })
    assert push_receipts.status_code == 200

    voice_log = [json.loads(line) for line in (live.logdir / 'voice-session.jsonl').read_text().splitlines()]
    progress_log = [json.loads(line) for line in (live.logdir / 'rtc-progress.jsonl').read_text().splitlines()]

    # Verify post-selection user & assistant transcripts carry same session, phase & visual facts
    post_user = [r for r in voice_log if r['event'] == 'user_transcript' and '下一步' in r['transcript']]
    assert len(post_user) == 1
    assert post_user[0]['session'] == session
    assert post_user[0]['phase'] == 'dripper'
    assert post_user[0]['bean_id'] == 'yunnan_catimor'
    assert post_user[0]['visual']['fresh'] is True
    assert post_user[0]['visual']['carafe_liquid'] == 'unknown'

    post_assistant = [r for r in voice_log if r['event'] == 'assistant_transcript']
    assert len(post_assistant) == 1 and '滤杯稳稳架' in post_assistant[0]['transcript']

    # Verify hold reason & cue timing metrics in both logs
    held_rows = [r for r in progress_log if r['id'] == progress_id and r['stage'] == 'held']
    assert len(held_rows) == 1
    assert held_rows[0]['reason'] == 'awaiting_bean_reply' and held_rows[0]['ai_status'] == '动作中'

    playing_rows = [r for r in progress_log if r['id'] == progress_id and r['stage'] == 'playing']
    assert len(playing_rows) == 1
    assert playing_rows[0]['wait_to_play_ms'] == 1230
    assert playing_rows[0]['submit_to_play_ms'] == 410
    assert 'state_to_playing_ms' in playing_rows[0]

    playbacks = [r for r in voice_log if r['event'] == 'playback_receipt']
    assert [r['stage'] for r in playbacks] == ['start', 'end']
    assert playbacks[1]['reason'] == 'completed' and playbacks[1]['position_ms'] == 3150

    assert client.delete(f'/api/live/{session}').status_code == 200


def test_voice_latency_receipts_pair_by_playback_and_do_not_claim_guidance(app_env, monkeypatch):
    client, server = setup_rtc_experience(app_env, monkeypatch)
    started = client.post('/api/live/start', json={
        'experience': True, 'voice_transport': 'rtc', 'source': 'camera',
    }).json()
    session = started['session']
    live = server.http_lives[session].live
    client.post(f'/api/live/{session}/push', json={
        'sequence': 1, 'messages': [{'kind': 'text', 'value': {
            'type': 'choose_bean', 'bean_id': 'yunnan_catimor',
        }}],
    })
    assert not live.choosing_bean
    audit_voice_utterance(live, 'user', '下一步呢')
    turn = live._voice_latency_turn['id']

    def push(sequence, state, identifier, kind='voice', **fields):
        result = client.post(f'/api/live/{session}/push', json={
            'sequence': sequence, 'messages': [{'kind': 'text', 'value': {
                'type': 'rtc_playback', 'state': state, 'playback_id': identifier,
                'utterance_kind': kind, **fields,
            }}],
        })
        assert result.status_code == 200

    push(2, 'start', 'guidance', 'guidance')
    assert not live._voice_latency_turn['claimed']
    push(3, 'start', 'answer')
    push(4, 'start', 'next-audio')
    push(5, 'end', 'answer', playback_duration_ms=1234, reason='interrupted')
    rows = [json.loads(row) for row in (live.logdir / 'voice-session.jsonl').read_text().splitlines()]
    receipts = [row for row in rows if row['event'] == 'playback_receipt']
    assert 'turn' not in receipts[0]
    assert receipts[1]['turn'] == receipts[3]['turn'] == turn
    assert receipts[1]['association'] == 'sequential'
    assert receipts[1]['asr_final_to_playback_receipt_ms'] >= 0
    assert 'turn' not in receipts[2]
    assert receipts[3]['playback_duration_ms'] == 1234
    assert receipts[3]['reason'] == 'interrupted'
    assert client.delete(f'/api/live/{session}').status_code == 200


def test_bean_voice_latency_keeps_interrupted_turn_across_new_user(app_env, monkeypatch):
    client, server = setup_rtc_experience(app_env, monkeypatch)
    started = client.post('/api/live/start', json={
        'experience': True, 'voice_transport': 'rtc', 'source': 'camera',
    }).json()
    session = started['session']
    live = server.http_lives[session].live
    assert live.choosing_bean

    def playback(sequence, state, identifier, **fields):
        return client.post(f'/api/live/{session}/push', json={
            'sequence': sequence, 'messages': [{'kind': 'text', 'value': {
                'type': 'rtc_playback', 'state': state, 'playback_id': identifier,
                'utterance_kind': 'voice', **fields,
            }}],
        })

    audit_voice_utterance(live, 'user', '你推荐哪款')
    first_turn = live._voice_latency_turn['id']
    assert playback(1, 'start', 'first').status_code == 200
    audit_voice_utterance(live, 'user', '等一下')
    second_turn = live._voice_latency_turn['id']
    assert playback(2, 'start', 'second').status_code == 200
    assert playback(3, 'end', 'first', reason='interrupted').status_code == 200
    assert playback(4, 'end', 'second', reason='completed').status_code == 200
    live.epoch += 1
    live.record_rtc_playback({'state': 'start', 'playback_id': 'reconnect', 'utterance_kind': 'voice'})
    rows = [json.loads(row) for row in (live.logdir / 'voice-session.jsonl').read_text().splitlines()]
    receipts = [row for row in rows if row['event'] == 'playback_receipt']
    assert [row.get('turn') for row in receipts] == [first_turn, second_turn, first_turn, second_turn, None]
    assert client.delete(f'/api/live/{session}').status_code == 200


def test_callback_captions_skip_duplicates_old_epoch_and_superseded_text(app_env):
    import asyncio
    from types import SimpleNamespace
    _, _, server, _ = app_env

    async def run():
        sent = []
        async def send_json(value):
            sent.append(value)
        live = object.__new__(server.Live)
        live.active = True
        live.preview_only = False
        live.voice_transport = 'rtc'
        live.epoch = 1
        live.id = 'test-caption'
        live.ws = SimpleNamespace(send_json=send_json)
        live.send_lock = asyncio.Lock()
        live.audio_tasks = set()
        live.schedule_rtc_caption('旧内容', 'old')
        live.schedule_rtc_caption('新内容', 'new')
        live.schedule_rtc_caption('新内容', 'new')
        await asyncio.gather(*live.audio_tasks)
        assert [x['text'] for x in sent] == ['新内容']
        assert sent[0]['epoch'] == 1 and sent[0]['session'] == 'test-caption'
        live.schedule_rtc_caption('旧会话', 'old-epoch')
        live.epoch = 2
        await asyncio.gather(*live.audio_tasks)
        assert len(sent) == 1
    asyncio.run(run())


def test_first_audio_observer_emits_only_nonempty_segment_start():
    import msgpack
    seen = []
    adapter = Adapter('https://example.test/observation',
                      on_first_audio=lambda identifier, size: seen.append((identifier, size)))
    adapter.started = adapter.ready = True
    for status, data in ((0, b''), (0, b'1234'), (1, b'5678'), (2, None), (1, b'12')):
        adapter.upstream(msgpack.packb({'type': 'audio', 'status': status,
                                      'data': data, 'utterance_id': 'u1'}, use_bin_type=True))
    adapter.upstream(msgpack.packb({'type': 'audio_control', 'action': 2}, use_bin_type=True))
    adapter.upstream(msgpack.packb({'type': 'audio', 'status': 0, 'data': b'123',
                                  'utterance_id': 'u2'}, use_bin_type=True))
    assert seen == [('u1', 4), ('u1', 2), ('u2', 3)]


def test_opening_receipt_survives_bean_selection_and_progress_log_oserror_is_isolated(app_env, monkeypatch):
    client, server = setup_rtc_experience(app_env, monkeypatch)
    started = client.post('/api/live/start', json={
        'experience': True, 'voice_transport': 'rtc', 'source': 'camera',
    }).json()
    session = started['session']
    bridge = server.http_lives[session]
    live = bridge.live
    opening_id = f'opening:{session}'

    # 1. Opening receipts sent while choosing_bean=True are recorded
    r1 = client.post(f'/api/live/{session}/push', json={
        'sequence': 1,
        'messages': [
            {'kind': 'text', 'value': {
                'type': 'rtc_progress_receipt', 'id': opening_id, 'stage': 'submitted',
                'turn': 1, 'source': 'proactive', 'attempt': 1, 'wait_to_submit_ms': 610,
            }},
        ],
    })
    assert r1.status_code == 200

    # 2. Bean selection keeps opening:<session> so terminal interrupted receipt is not lost
    binding = server.rtc_model.binding(live)
    cb = client.post(
        f'/internal/rtc-model/{session}/v1/chat/completions',
        headers={'Authorization': 'Bearer ' + binding['api_key']},
        json={'model': binding['model'], 'stream': False,
              'messages': [{'role': 'user', 'content': '<user_speech>选云南这支。</user_speech>'}]},
    )
    assert cb.status_code == 200
    assert not live.choosing_bean

    # 3. Simulate OSError only on rtc-progress.jsonl and verify /push batch + clock still succeed
    original_log = live.log

    def flaky_log(filename, value):
        if filename == 'rtc-progress.jsonl':
            raise OSError('disk full')
        return original_log(filename, value)

    monkeypatch.setattr(live, 'log', flaky_log)
    r2 = client.post(f'/api/live/{session}/push', json={
        'sequence': 2,
        'messages': [
            {'kind': 'text', 'value': {
                'type': 'rtc_progress_receipt', 'id': opening_id, 'stage': 'interrupted',
                'turn': 1, 'source': 'proactive', 'attempt': 1, 'reason': 'bean_selected',
            }},
            {'kind': 'text', 'value': {'type': 'clock', 't': 1.5}},
        ],
    })
    assert r2.status_code == 200
    assert bridge.sequence == 2
    assert live.last_tick == 1.5

    # 4. Out-of-range numeric fields in log_voice_session are rejected cleanly
    live.log_voice_session('playback_receipt', position_ms=-5, audio_bytes=999_999_999_999)
    voice_rows = [json.loads(line) for line in (live.logdir / 'voice-session.jsonl').read_text().splitlines()]
    interrupted_opening = [
        r for r in voice_rows
        if r['event'] == 'progress_receipt' and r.get('progress_id') == opening_id and r.get('stage') == 'interrupted'
    ]
    assert len(interrupted_opening) == 1
    assert interrupted_opening[0]['reason'] == 'bean_selected'
    bad_playback = voice_rows[-1]
    assert 'position_ms' not in bad_playback and 'audio_bytes' not in bad_playback
    assert client.delete(f'/api/live/{session}').status_code == 200
