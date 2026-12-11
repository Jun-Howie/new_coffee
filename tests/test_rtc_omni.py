import asyncio
import base64
import json
from types import SimpleNamespace

import pytest

from coffee_helper import rtc_omni
from coffee_helper.domain import Coach, Recipe


def test_camera_bootstrap_and_live_rate_are_bounded():
    gate = rtc_omni.VideoInput(True)
    def frame(t):
        return {'type': 'input_video_frame.append', 'capture_us': t}
    with pytest.raises(ValueError):
        gate.allow(frame(0), updated=False, ready=False, now=1)
    assert gate.allow(frame(0), updated=True, ready=False, now=1)
    with pytest.raises(ValueError):
        gate.allow(frame(0), updated=True, ready=False, now=1.1)
    assert not gate.allow(frame(10), updated=True, ready=True, now=1.5)
    assert gate.allow(frame(1000000), updated=True, ready=True, now=2)
    assert not gate.allow(frame(900000), updated=True, ready=True, now=3)
    assert gate.allow({'type': 'playback.ack'}, updated=True, ready=True, now=2.1)
    with pytest.raises(ValueError):
        rtc_omni.VideoInput(False).allow(frame(0), updated=True, ready=True, now=1)


def test_one_hz_camera_tolerates_transport_jitter_without_doubling_interval():
    gate = rtc_omni.VideoInput(True)
    frame = lambda t: {'type': 'input_video_frame.append', 'capture_us': t}
    assert gate.allow(frame(0), updated=True, ready=False, now=0)
    for capture, arrival in ((1000000, .99), (2000000, 2.01), (3000000, 2.98), (4000000, 4.00)):
        assert gate.allow(frame(capture), updated=True, ready=True, now=arrival)
    assert not gate.allow(frame(4100000), updated=True, ready=True, now=4.1)
    assert not gate.allow(frame(4000000), updated=True, ready=True, now=5)


def test_video_message_validates_actual_jpeg_and_preserves_camera_boundary():
    import io
    from PIL import Image
    encoded = io.BytesIO()
    Image.new('RGB', (64, 32)).save(encoded, format='JPEG')
    row = {'type': 'input_video_frame.append', 'capture_us': 0,
           'jpeg': base64.b64encode(encoded.getvalue()).decode()}
    assert rtc_omni.client_message(json.dumps(row)) == row
    for change in ({'capture_us': -1}, {'capture_us': 1.5}, {'unexpected': 1},
                   {'jpeg': base64.b64encode(b'not an image'*100).decode()},
                   {'jpeg': base64.b64encode(bytes(256*1024+1)).decode()}):
        with pytest.raises(ValueError):
            rtc_omni.client_message(json.dumps({**row, **change}))
    live = SimpleNamespace(choosing_bean=True, selected_bean=None, epoch=1, omni_video=True)
    assert rtc_omni.configuration(live)['session']['video_enabled'] is True
    view = rtc_omni.state(live)
    assert view['camera_input'] is True
    assert view['visual_available'] is False and view['observation'] is None


def test_workflow_diagnostics_keep_decisions_and_strip_untrusted_payloads():
    observation = rtc_omni.sanitized_workflow_event({
        'type': 'workflow.observation', 'seq': 7, 'workflow_id': 'coffee-live-guide',
        'run_id': 'run', 'facts': {'dripper_seated': 'unknown', 'bad': 'maybe'},
        'confidence': {'dripper_seated': .895, 'bad': 4},
        'evidence': 'visual criteria ' * 200,
        'source': {'frame_capture_us': [1_000_000, 2_000_000], 'jpeg': 'secret-image'},
        'jpeg': 'secret-image', 'frames': ['secret-image'],
    })
    assert observation['facts'] == {'dripper_seated': 'unknown'}
    assert observation['confidence'] == {'dripper_seated': .895}
    assert observation['source'] == {'frame_capture_us': [1_000_000, 2_000_000]}
    assert len(observation['evidence']) == 1024
    assert 'jpeg' not in json.dumps(observation)

    node = rtc_omni.sanitized_workflow_event({
        'type': 'workflow.node', 'seq': 8, 'workflow_id': 'coffee-live-guide',
        'run_id': 'run', 'node': 'setup', 'status': 'completed', 'time_ms': 2200,
        'proof': {'jpeg': 'secret-image'},
    })
    assert node == {'type': 'workflow.node', 'seq': 8, 'workflow_id': 'coffee-live-guide',
                    'run_id': 'run', 'node': 'setup', 'status': 'completed', 'time_ms': 2200}
    assert rtc_omni.sanitized_workflow_event({'type': 'response.utterance'}) is None


def test_assistant_persona_is_first_person_xiaoxiong():
    live = SimpleNamespace(choosing_bean=True, selected_bean=None, epoch=1, omni_video=False)
    config = rtc_omni.configuration(live)['session']
    assert config['assistant_name'] == ''
    assert config['assistant_aliases'] == []
    assert '小熊' in config['custom_words']
    prompt = config['system_prompt']
    assert '你是小熊（咖啡大师小熊）' in prompt
    assert '咖啡大师小熊' in prompt
    assert '我这就给你演示一下' in prompt
    assert '让小熊给你演示' in prompt
    assert '麦麦' not in prompt and '奶油团子' not in prompt
    description = rtc_omni.DEMONSTRATE_TOOL['function']['description']
    assert '你自己在屏幕上演示该手冲动作' in description
    assert '我这就给你演示一下' in description
    assert '麦麦' not in description and '奶油团子' not in description
    assert rtc_omni.addressed_main_clause('咖啡大师小熊，我想喝杏子红茶这支。').startswith('我想喝杏子红茶')
    assert rtc_omni.addressed_main_clause('麦麦，我想喝杏子红茶这支。').startswith('我想喝杏子红茶')


@pytest.mark.parametrize('text', [
    '我想选择这个杏子红茶，买买。',
    '我想选择这个杏子红茶，麦麦。',
    '咖啡大师小熊，我想选择这个杏子红茶。',
    '我选择杏子红茶。',
])
def test_noisy_explicit_order_retains_two_catalog_anchors(text):
    command = rtc_omni.selection_command(text)
    assert rtc_omni.bean_dialogue.interpret(command)[0] == 'ethiopia_bensa_natural_74158'


@pytest.mark.parametrize('text', [
    '我不想选择这个杏子红茶，买买。',
    '他说我想选择这个杏子红茶，买买。',
    '我想选择这个杏子红茶会不会苦？',
    '我想选择杏子红茶和平衡坚果。',
    '如果我想选择杏子红茶呢？',
])
def test_noisy_name_does_not_override_question_negation_or_quote(text):
    assert rtc_omni.bean_dialogue.interpret(rtc_omni.selection_command(text))[0] is None


@pytest.mark.parametrize('text,accepted', [
    ('滤杯放好了，你看一下。', True),
    ('滤杯放好了吗，你看一下？', False),
    ('我没放好滤杯，你看一下。', False),
    ('你说滤杯放好了，你看一下。', False),
])
def test_completion_followed_by_inspection_retains_report_semantics(text, accepted):
    from coffee_helper.domain import Coach, Recipe
    coach = Coach(Recipe())
    calls = []
    async def publish():
        calls.append(True)
    live = SimpleNamespace(active=True, choosing_bean=False, epoch=1, coach=coach,
        resume_needs_confirmation=False, publish=publish, log_voice_session=lambda *a, **k: None)
    event = {'item_id': 'one', 'record': {'current': {'text': text, 'rejected': False}}}
    asyncio.run(rtc_omni.committed(live, event))
    assert bool(calls) is accepted


def test_audio_is_paired_bounded_and_cannot_change_configuration():
    audio = base64.b64encode(bytes(640)).decode()
    row = {'type': 'input_audio_buffer.append', 'start_sample': 0,
           'audio': audio, 'playback_reference': audio}
    assert rtc_omni.client_message(json.dumps(row)) == row
    for delta in ({'start_sample': -1}, {'audio': base64.b64encode(bytes(4000)).decode()},
                  {'playback_reference': ''}, {'endpoint': 'ws://elsewhere'}):
        with pytest.raises(ValueError):
            rtc_omni.client_message(json.dumps({**row, **delta}))
    assert rtc_omni.client_message(json.dumps({
        'type': 'session.update', 'session': {'video_enabled': True},
    })) == {'type': 'session.update', 'session': {'video_enabled': True}}
    for message in ({'type': 'session.update', 'session': {}},
                    {'type': 'session.update', 'session': {'video_enabled': True, 'tools': []}},
                    {'type': 'tool.result', 'result': {}},
                    {'type': 'workflow.start', 'workflow_id': 'coffee-guide'}):
        with pytest.raises(ValueError):
            rtc_omni.client_message(json.dumps(message))


def test_state_is_explicitly_without_visual_evidence():
    live = SimpleNamespace(choosing_bean=False,
                           selected_bean={'id': 'ethiopia_bensa_washed_74158'}, epoch=3,
                           coach=SimpleNamespace(phase=SimpleNamespace(value='grounds'), pending_actions=set()),
                           rtc_observation=SimpleNamespace(read=lambda live: {'workflow': {'pours': 0, 'next_action': {'key': 'check_view', 'instruction': '请开镜头'}}}))
    result = rtc_omni.state(live)
    assert result['visual_available'] is False and result['observation'] is None
    assert result['phase'] == 'grounds' and result['workflow']['pours'] == 0
    assert '咖啡粉加好了' in result['workflow']['next_action']['instruction']
    assert '镜头' not in json.dumps(result, ensure_ascii=False)
    assert rtc_omni.configuration(live)['session']['video_enabled'] is False


def test_committed_selection_is_idempotent_and_only_explicit():
    chosen = []
    async def choose(identifier, **kwargs):
        chosen.append(identifier)
        return True
    live = SimpleNamespace(active=True, choosing_bean=True, bean_proposal=None, epoch=1,
                           choose_bean=choose, log_voice_session=lambda *a, **k: None)
    event = {'item_id': 'a', 'record': {'current': {'text': '麦麦，我想喝杏子红茶这支。', 'rejected': False}}}
    async def run():
        await rtc_omni.committed(live, event)
        await rtc_omni.committed(live, event)
        await rtc_omni.committed(live, {'item_id': 'b', 'record': {'current': {'text': '不要杏子红茶', 'rejected': False}}})
        await rtc_omni.committed(live, {'item_id': 'c', 'record': {'current': {'text': '我选杏子红茶', 'rejected': True}}})
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


def test_committed_user_report_uses_existing_coach_with_empty_visual_evidence():
    calls = []
    async def publish():
        calls.append('published')
    live = SimpleNamespace(active=True, choosing_bean=False, epoch=1, resume_needs_confirmation=False,
                           coach=SimpleNamespace(confirm_spoken=lambda *a, **k: calls.append((a, k)) or True),
                           publish=publish, log_voice_session=lambda *a, **k: None)
    asyncio.run(rtc_omni.committed(live, {
        'item_id': 'report', 'record': {'current': {'text': '我已经加入咖啡粉了', 'rejected': False}}}))
    assert calls[0][0][0] == 'grounds_added'
    assert calls[0][1]['evidence'] == {}
    assert calls[-1] == 'published'


def gate_live():
    return SimpleNamespace(epoch=1, choosing_bean=False,
        coach=SimpleNamespace(phase=SimpleNamespace(value='paper'), phase_since=2))


def gate_event(kind, text=None, revision=7, response='r1'):
    event = {'type': kind, 'epoch': 1, 'configuration_revision': 1,
             'input_revision': revision, 'response_id': response}
    if text:
        event['record'] = {'current': {'text': text, 'rejected': False}}
        event['source_identity'] = {key: event[key] for key in
                                   ('epoch', 'configuration_revision', 'input_revision')}
    return event


def test_progress_audio_is_cancelled_without_this_turns_state_tool():
    gate = rtc_omni.GuidanceGate()
    live = gate_live()
    gate.note_input(live, gate_event('input_audio_transcription.committed', '接下来怎么做？'))
    assert not gate.allow(live, gate_event('response.utterance'))
    assert not gate.allow(live, gate_event('response.audio.delta'))
    assert gate.allow(live, gate_event('response.audio.delta', response='another'))


def test_tools_from_other_inputs_and_previous_phases_cannot_allow_guidance():
    live = gate_live()
    gate = rtc_omni.GuidanceGate()
    gate.note_input(live, gate_event('input_audio_transcription.committed', '滤杯放好了'))
    gate.note_tool(live, gate_event('response.tool.call', revision=6))
    assert not gate.allow(live, gate_event('response.utterance'))
    gate = rtc_omni.GuidanceGate()
    gate.note_input(live, gate_event('input_audio_transcription.committed', '滤杯放好了'))
    gate.note_tool(live, gate_event('response.tool.call'))
    live.coach.phase_since = 3
    assert not gate.allow(live, gate_event('response.utterance'))


def test_current_tool_releases_guidance_but_chat_needs_no_tool():
    live = gate_live()
    gate = rtc_omni.GuidanceGate()
    gate.note_input(live, gate_event('input_audio_transcription.committed', '接下来怎么做？'))
    gate.note_tool(live, gate_event('response.tool.call'))
    assert gate.allow(live, gate_event('response.utterance'))
    assert gate.allow(live, gate_event('response.audio.delta'))
    gate.note_input(live, gate_event('input_audio_transcription.committed', '你今天开心吗？', revision=8))
    assert gate.allow(live, gate_event('response.utterance', revision=8, response='chat'))


def test_initial_selection_and_other_response_are_not_blocked():
    live = gate_live()
    live.choosing_bean = True
    gate = rtc_omni.GuidanceGate()
    gate.note_input(live, gate_event('input_audio_transcription.committed', '麦麦，我想喝杏子红茶这支。'))
    assert gate.allow(live, gate_event('response.utterance'))


@pytest.mark.parametrize('text', [
    '我喝这个杏子红茶的豆子可以吗？',
    '麦麦，我喝这个杏子红茶的豆子可以吗？',
    '我想喝这支杏子红茶咖啡豆，可以吗？',
    '小熊，我选杏子红茶行吗？',
    '我就要杏子红茶好吗？',
])
def test_polite_explicit_order_commits_and_retries_are_idempotent(text):
    chosen = []
    logs = []
    async def choose(identifier, **kwargs):
        chosen.append(identifier)
        return True
    live = SimpleNamespace(active=True, choosing_bean=True, bean_proposal=None, epoch=1,
                           choose_bean=choose, log_voice_session=lambda *a, **kw: logs.append((a, kw)))
    event = {'item_id': 'polite-order', 'record': {'current': {'text': text, 'rejected': False}}}
    async def run():
        await rtc_omni.committed(live, event)
        await rtc_omni.committed(live, event)
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']
    assert next(kw['transcript'] for args, kw in logs if args[0] == 'omni_user_commit') == text


@pytest.mark.parametrize('text', [
    '杏子红茶怎么样？',
    '这支杏子红茶可以吗？',
    '我不喝杏子红茶',
    '我喝杏子红茶会不会苦？',
    '我喝杏子红茶还是平衡坚果可以吗？',
    '他说我喝杏子红茶可以吗？',
    '“我喝杏子红茶可以吗？”',
])
def test_polite_order_does_not_select_preferences_negatives_or_multiple_beans(text):
    chosen = []
    async def choose(identifier, **kwargs):
        chosen.append(identifier)
        return True
    live = SimpleNamespace(active=True, choosing_bean=True, bean_proposal=None, epoch=1,
                           choose_bean=choose, log_voice_session=lambda *a, **kw: None)
    asyncio.run(rtc_omni.committed(live, {
        'item_id': 'question', 'record': {'current': {'text': text, 'rejected': False}}}))
    assert not chosen


def selection_live():
    chosen = []
    logs = []
    async def choose(identifier, **kwargs):
        chosen.append(identifier)
        return True
    live = SimpleNamespace(active=True, choosing_bean=True, bean_proposal=None, epoch=1,
                           choose_bean=choose, log_voice_session=lambda *a, **kw: logs.append((a, kw)))
    return live, chosen


async def say_to_selection(live, text, item):
    await rtc_omni.committed(live, {
        'item_id': item, 'record': {'current': {'text': text, 'rejected': False}}})


def play_offer(live, *, complete=True, text='还没提交豆款呢，确认一下，就选杏子红茶，对吧？'):
    rtc_omni.note_bean_output(live, {'type': 'response.utterance', 'text': text,
        'utterance_id': 'offer', 'response_id': 'proposal'})
    if complete:
        rtc_omni.note_bean_output(live, {'type': 'playback.completed', 'utterance_id': 'offer'})


@pytest.mark.parametrize('text', ['嗯，我选择杏子红茶。', '好的，我就选择杏子红茶。', '那我选择杏子红茶。', '麦麦，嗯，我选择杏子红茶。'])
def test_colloquial_explicit_selection_commits(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'explicit'))
    assert chosen == ['ethiopia_bensa_natural_74158']


@pytest.mark.parametrize('reply', ['对。', '是的。', '好。', '好的', '就这支', '可以'])
def test_short_confirmation_consumes_completed_offer_once(reply):
    live, chosen = selection_live()
    async def run():
        await say_to_selection(live, '那我选好了吗？', 'question')
        play_offer(live)
        await say_to_selection(live, reply, 'yes')
        await say_to_selection(live, reply, 'yes')
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


@pytest.mark.parametrize('condition', ['missing', 'incomplete', 'interrupted', 'topic', 'negative', 'old_epoch', 'multiple'])
def test_unheard_old_or_ambiguous_offer_cannot_authorize_short_confirmation(condition):
    live, chosen = selection_live()
    live.bean_proposal = 'ethiopia_bensa_natural_74158'
    async def run():
        await say_to_selection(live, '那我选好了吗？', 'question')
        if condition != 'missing':
            text = ('选杏子红茶还是平衡坚果，确认吗？' if condition == 'multiple'
                    else '就选杏子红茶，对吧？')
            play_offer(live, complete=condition not in ('incomplete', 'interrupted'), text=text)
        if condition == 'interrupted':
            rtc_omni.note_bean_output(live, {'type': 'playback.clear', 'response_ids': ['proposal']})
        if condition == 'topic':
            await say_to_selection(live, '今天天气怎样？', 'weather')
        if condition == 'negative':
            await say_to_selection(live, '我不喝杏子红茶。', 'no')
        if condition == 'old_epoch':
            live.epoch += 1
        await say_to_selection(live, '对。', 'yes')
        await say_to_selection(live, '好。', 'again')
    asyncio.run(run())
    assert not chosen


def test_selection_status_question_keeps_candidate_but_requires_completed_new_offer():
    live, chosen = selection_live()
    live.bean_proposal = 'ethiopia_bensa_natural_74158'
    async def run():
        await say_to_selection(live, '那我选好了吗？', 'status')
        assert live.bean_proposal == 'ethiopia_bensa_natural_74158'
        play_offer(live)
        await say_to_selection(live, '对。', 'confirmed')
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


def test_negative_assistant_question_cannot_authorize_yes():
    live, chosen = selection_live()
    async def run():
        await say_to_selection(live, '杏子红茶怎么样？', 'question')
        play_offer(live, text='不要选杏子红茶，好吗？')
        await say_to_selection(live, '对。', 'agree')
    asyncio.run(run())
    assert not chosen


def test_old_response_identity_cannot_create_fresh_offer():
    live, chosen = selection_live()
    live._omni_latest_input_key = (1, 1, 9)
    rtc_omni.note_bean_output(live, {
        'type': 'response.utterance', 'text': '就选杏子红茶，对吧？',
        'utterance_id': 'old', 'response_id': 'old-response',
        'epoch': 1, 'configuration_revision': 1, 'input_revision': 8})
    rtc_omni.note_bean_output(live, {'type': 'playback.completed', 'utterance_id': 'old'})
    asyncio.run(say_to_selection(live, '对。', 'yes'))
    assert not chosen


@pytest.mark.parametrize('text', [
    '我确认了解杏子红茶豆的风味，你喝过吗？',
    '确认一下杏子红茶的味道，你喝过吗？',
    '杏子红茶有花香，确认对吗？',
    '就选杏子红茶，味道会酸吗？',
])
def test_bean_mention_and_unrelated_question_do_not_authorize_yes(text):
    live, chosen = selection_live()
    async def run():
        await say_to_selection(live, '杏子红茶怎么样？', 'question')
        play_offer(live, text=text)
        await say_to_selection(live, '对。', 'agree')
    asyncio.run(run())
    assert not chosen


@pytest.mark.parametrize('text', [
    '我想选择这个杏子红茶的豆子，可以吗？',
    '麦麦，我想选择这个杏子红茶的豆子，可以吗？',
    '嗯，我想选择这个杏子红茶的豆子，行吗？',
    '我想喝这款杏子红茶的咖啡豆好吗？',
    '我就要杏子红茶的豆子。',
])
def test_combined_order_skeleton_keeps_regional_name_recovery(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'combination'))
    assert chosen == ['ethiopia_bensa_natural_74158']


@pytest.mark.parametrize('condition', ['complete', 'candidate_missing', 'question_missing',
    'interrupted', 'different_response', 'different_identity', 'multiple', 'topic', 'negative'])
def test_split_confirmation_requires_both_units_from_same_response(condition):
    live, chosen = selection_live()
    async def run():
        await say_to_selection(live, '杏子红茶的风味怎么样？', 'q')
        first = {'type': 'response.utterance', 'utterance_id': 'named',
                 'response_id': 'same', 'text': '这款杏子红茶有白兰花风味。'}
        second = {'type': 'response.utterance', 'utterance_id': 'ask',
                  'response_id': 'same', 'text': '确认选这款吗？'}
        if condition == 'different_response':
            second['response_id'] = 'other'
        if condition == 'different_identity':
            second.update(epoch=1, configuration_revision=1, input_revision=3)
        if condition == 'multiple':
            first['text'] += '平衡坚果也有果香。'
        rtc_omni.note_bean_output(live, first)
        rtc_omni.note_bean_output(live, second)
        if condition != 'candidate_missing':
            rtc_omni.note_bean_output(live, {'type': 'playback.completed', 'utterance_id': 'named'})
        if condition != 'question_missing':
            rtc_omni.note_bean_output(live, {'type': 'playback.completed', 'utterance_id': 'ask'})
        if condition == 'interrupted':
            rtc_omni.note_bean_output(live, {'type': 'playback.clear', 'response_ids': ['same']})
        if condition in ('topic', 'negative'):
            await say_to_selection(live, '今天天气如何？' if condition == 'topic' else '我不选杏子红茶。', 'divert')
        await say_to_selection(live, '确认。', 'yes')
        await say_to_selection(live, '确认。', 'yes')
    asyncio.run(run())
    assert chosen == (['ethiopia_bensa_natural_74158'] if condition == 'complete' else [])


@pytest.mark.parametrize('text,blocked', [
    ('好的，已经帮你选定杏子红茶。', True),
    ('我已经提交这款杏子红茶豆了。', True),
    ('还没提交豆款呢，确认一下，就选杏子红茶，对吧？', False),
    ('我没有选定这支杏子红茶豆。', False),
    ('杏子红茶有白兰花风味。', False),
])
def test_selection_claim_is_blocked_before_backend_commit(text, blocked):
    live = gate_live()
    live.choosing_bean = True
    gate = rtc_omni.GuidanceGate()
    event = {**gate_event('response.utterance'), 'text': text}
    assert gate.allow(live, event) is not blocked
    assert gate.allow(live, gate_event('response.audio.delta')) is not blocked


def test_wrong_response_playback_receipt_cannot_authorize_confirmation():
    live, chosen = selection_live()
    async def run():
        await say_to_selection(live, '杏子红茶怎么样？', 'question')
        play_offer(live, complete=False)
        rtc_omni.note_bean_output(live, {'type': 'playback.completed',
            'utterance_id': 'offer', 'response_id': 'another-response'})
        await say_to_selection(live, '确定。', 'yes')
    asyncio.run(run())
    assert not chosen


@pytest.mark.parametrize('text', ['我选杏子红茶？', '嗯，我选择杏子红茶？', '我想喝杏子红茶?', '我选择这个杏子红茶的豆子？'])
def test_plain_question_mark_does_not_become_order(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'question'))
    assert not chosen


@pytest.mark.parametrize('text,blocked', [
    ('好嘞，杏子红茶，这就给你安排上。', True),
    ('好嘞，杏子红茶，确认了。', True),
    ('杏子红茶这款豆，这就给你安排上。', True),
    ('好嘞，杏子红茶，这就给你安排上，可以吗？', False),
    ('杏子红茶，确认了吗？', False),
    ('杏子红茶，还没给你安排上。', False),
    ('杏子红茶，没有确认了。', False),
    ('你的座位，这就给你安排上。', False),
    ('刚才的时间，确认了。', False),
])
def test_named_arrangement_claims_require_selection_commit(text, blocked):
    live = gate_live()
    live.choosing_bean = True
    gate = rtc_omni.GuidanceGate()
    event = {**gate_event('response.utterance'), 'text': text}
    assert gate.allow(live, event) is not blocked


@pytest.mark.parametrize('text', [
    '我想喝杏子红茶这只豆子。',
    '麦麦，我想喝杏子红茶这只豆子。',
    '我想选择这只杏子红茶的豆子，可以吗？',
    '我想喝一只杏子红茶的豆子。',
    '我想喝这个杏子红茶这款咖啡豆。',
    '我想选择杏子红茶这支豆子，可以吗？',
    '我想选择杏子红茶这只豆子，可以吗？',
])
def test_catalog_classifier_normalization_combines_with_existing_orders(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'classifier'))
    assert chosen == ['ethiopia_bensa_natural_74158']


@pytest.mark.parametrize('answer', ['确确认。', '确认。', '确确定。', '确定。'])
def test_single_utterance_named_candidate_and_classifier_question_accept_short_yes(answer):
    live, chosen = selection_live()
    async def run():
        source = {'epoch': 1, 'configuration_revision': 1, 'input_revision': 15}
        await rtc_omni.committed(live, {
            'type': 'input_audio_transcription.committed',
            'item_id': 'question', 'turn_id': 'question-turn',
            'source_identity': source,
            'record': {'current': {'text': '杏子红茶的风味怎么样？', 'rejected': False,
                                   'start_sample': 32000, 'end_sample': 64000}},
        })
        assert live._omni_latest_input_key == (1, 1, 15)
        rtc_omni.note_bean_output(live, {
            'type': 'response.utterance', **source,
            'response_id': 'confirmation-response', 'utterance_id': 'confirmation-unit',
            'text': '杏子红茶，厌氧水洗的，风味有白兰花、山胡椒、枫糖、木姜子和绿茶。确认选这只吗？',
        })
        rtc_omni.note_bean_output(live, {
            'type': 'playback.completed', **source,
            'response_id': 'confirmation-response', 'utterance_id': 'confirmation-unit',
            'played_samples': 220500, 'sampling_rate': 22050,
        })
        assert live._omni_bean_offer['response_id'] == 'confirmation-response'
        confirmation = {
            'type': 'input_audio_transcription.committed',
            'item_id': 'agree', 'turn_id': 'agree-turn',
            'source_identity': {**source, 'input_revision': 31},
            'record': {'current': {'text': answer, 'rejected': False,
                                   'start_sample': 64000, 'end_sample': 96000}},
        }
        await rtc_omni.committed(live, confirmation)
        await rtc_omni.committed(live, confirmation)
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


@pytest.mark.parametrize('text', [
    '我不喝杏子红茶这只豆子。',
    '我想喝杏子红茶这只豆子？',
    '这只杏子红茶的豆子可以吗？',
    '我想喝一只杏子红茶和平衡坚果的豆子。',
    '如果我想喝杏子红茶这只豆子可以吗？',
    '他说我想喝杏子红茶这只豆子。',
    '确确认杏子红茶和平衡坚果。',
])
def test_classifier_and_repeated_syllables_do_not_weaken_authorization(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'ambiguous'))
    assert not chosen


@pytest.mark.parametrize('text,blocked', [
    ('杏子红茶，已经确认啦。', True),
    ('杏子红茶，已经确认好了。', True),
    ('杏子红茶，已经确认了吗？', False),
    ('杏子红茶，还没有确认好。', False),
    ('杏子红茶，已经确认了它的产地。', False),
    ('会议时间已经确认啦。', False),
])
def test_named_confirmation_variants_block_only_premature_selection_claims(text, blocked):
    live = gate_live()
    live.choosing_bean = True
    gate = rtc_omni.GuidanceGate()
    assert gate.allow(live, {**gate_event('response.utterance'), 'text': text}) is not blocked


@pytest.mark.parametrize('prefix', ['对的，', '对，', '是的，', '嗯，', '好的，', '那，', '行，', '可以，', '麦麦，对的，'])
@pytest.mark.parametrize('verb', ['选择', '选', '想选择', '想喝'])
@pytest.mark.parametrize('bean_phrase', ['这个杏子红茶的豆子', '杏子红茶这个豆子', '这支杏子红茶的豆子'])
def test_affirmative_marker_order_combinations(prefix, verb, bean_phrase):
    live, chosen = selection_live()
    original = prefix + '我' + verb + bean_phrase + '。'
    asyncio.run(say_to_selection(live, original, 'combination'))
    assert chosen == ['ethiopia_bensa_natural_74158']


@pytest.mark.parametrize('text', [
    '对的，我想选择杏子红茶这个豆子。',
    '我想喝杏子红茶这只豆子。',
    '我想选择这个杏子红茶的豆子，可以吗？',
    '嗯，我选择杏子红茶。',
])
def test_four_actual_order_regressions_preserve_original_transcript(text):
    accepted = []
    captured = []
    async def choose(identifier, **kwargs):
        accepted.append(identifier)
        return True
    live = SimpleNamespace(active=True, choosing_bean=True, bean_proposal=None, epoch=1,
                           choose_bean=choose, log_voice_session=lambda event, **kw: captured.append((event, kw)))
    asyncio.run(say_to_selection(live, text, 'real-order'))
    assert accepted == ['ethiopia_bensa_natural_74158']
    assert next(fields['transcript'] for event, fields in captured if event == 'omni_user_commit') == text


@pytest.mark.parametrize('text', [
    '对的，我不想选择杏子红茶这个豆子。',
    '是的，如果我选择杏子红茶这个豆子，可以吗？',
    '好的，他说我想选择杏子红茶这个豆子。',
    '行，我想选择杏子红茶这个豆子？',
    '可以，我想喝杏子红茶这个豆子会不会苦？',
    '对的，我想选择杏子红茶和平衡坚果。',
    '对的',
    '可以',
])
def test_affirmative_prefix_without_complete_order_needs_no_commit(text):
    live, chosen = selection_live()
    live.bean_proposal = 'ethiopia_bensa_natural_74158'
    asyncio.run(say_to_selection(live, text, 'ambiguous'))
    assert not chosen


@pytest.mark.parametrize('text,blocked', [
    ('现在请把分享壶和滤杯摆好，我们准备开始冲煮。', True),
    ('请先把分享壶和滤杯放好，开始冲煮吧。', True),
    ('选好后请把分享壶和滤杯摆好，我们准备开始冲煮。', False),
    ('确认后把分享壶和滤杯放好，准备冲煮。', False),
    ('如果你决定冲煮，请先把分享壶和滤杯摆好。', False),
    ('一般建议先把分享壶和滤杯摆好再开始冲煮。', False),
    ('还不能开始冲煮，不要把分享壶和滤杯摆好。', False),
    ('你知道分享壶和滤杯一般怎么摆好吗？', False),
])
def test_uncommitted_immediate_setup_is_blocked_but_conditions_and_advice_pass(text, blocked):
    live = gate_live()
    live.choosing_bean = True
    gate = rtc_omni.GuidanceGate()
    event = {**gate_event('response.utterance'), 'text': text}
    assert gate.allow(live, event) is not blocked


def greeting_live():
    return SimpleNamespace(id='cup', epoch=1, choosing_bean=True, selected_bean=None)


def test_greeting_starts_once_per_cup_even_after_reconnect():
    sent = []
    async def send(event):
        sent.append(event)
    live = greeting_live()
    async def run():
        original = rtc_omni.Greeting(live, send)
        await original.maybe_start()
        await original.maybe_start()
        live.epoch += 1
        await rtc_omni.Greeting(live, send).maybe_start()
    asyncio.run(run())
    assert [event['type'] for event in sent] == ['workflow.start']


@pytest.mark.parametrize('before_result', [False, True])
def test_greeting_cancel_follows_owned_result_after_early_input(before_result):
    sent = []
    async def send(event):
        sent.append(event)
    live = greeting_live()
    async def run():
        greeting = rtc_omni.Greeting(live, send)
        await greeting.maybe_start()
        if before_result:
            await greeting.observe({'type': 'input_audio_transcription.committed',
                                    'record': {'current': {'text': '麦麦，我想选杏子红茶。', 'rejected': False}}})
        await greeting.observe({'type': 'workflow.result', 'request_id': greeting.request_id,
                                'result': {'run_id': 'owned'}})
        if not before_result:
            await greeting.observe({'type': 'input_audio_transcription.committed',
                                    'record': {'current': {'text': '麦麦，我想选杏子红茶。', 'rejected': False}}})
        await greeting.retire()
    asyncio.run(run())
    assert [event['type'] for event in sent] == ['workflow.start', 'workflow.cancel']
    assert sent[1]['run_id'] == 'owned'


def test_greeting_uses_delivery_receipt_and_does_not_cancel_other_workflow():
    sent = []
    async def send(event):
        sent.append(event)
    live = greeting_live()
    async def run():
        greeting = rtc_omni.Greeting(live, send)
        await greeting.maybe_start()
        await greeting.observe({'type': 'workflow.result', 'request_id': 'unrelated',
                                'result': {'run_id': 'other'}})
        await greeting.observe({'type': 'workflow.result', 'request_id': greeting.request_id,
                                'result': {'run_id': 'owned'}})
        await greeting.observe({'type': 'workflow.guidance', 'run_id': 'other', 'status': 'delivered'})
        await greeting.observe({'type': 'response.done', 'response_id': 'greeting'})
        assert len(sent) == 1
        await greeting.observe({'type': 'workflow.guidance', 'run_id': 'owned', 'status': 'delivered'})
    asyncio.run(run())
    assert len(sent) == 2 and sent[-1]['run_id'] == 'owned'


def test_page_selection_before_start_skips_greeting_and_during_start_retires_owned_run():
    sent = []
    async def send(event):
        sent.append(event)
    live = greeting_live()
    async def run():
        greeting = rtc_omni.Greeting(live, send)
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        await greeting.maybe_start()
        assert not sent
        live.selected_bean = None
        await greeting.maybe_start()
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        await greeting.observe({'type': 'workflow.result', 'request_id': greeting.request_id,
                                'result': {'run_id': 'owned'}})
    asyncio.run(run())
    assert [event['type'] for event in sent] == ['workflow.start', 'workflow.cancel']


def test_only_greeting_definition_is_loaded_without_brewing_workflow():
    config = rtc_omni.configuration(greeting_live())['session']
    assert config['workflows'] == [rtc_omni.greeting_workflow(), rtc_omni.omni_clarification.workflow()]
    graph = config['workflows'][0]
    assert list(graph['flow']['nodes']) == ['hello']
    assert '今天想喝什么咖啡啊？' in graph['flow']['nodes']['hello']['task_messages'][0]['content']


def test_greeting_expiry_retires_before_upstream_timeout():
    sent = []
    clock = [0.]
    async def send(event):
        sent.append(event)
    async def run():
        greeting = rtc_omni.Greeting(greeting_live(), send, clock=lambda: clock[0])
        await greeting.maybe_start()
        await greeting.observe({'type': 'workflow.result', 'request_id': greeting.request_id,
                                'result': {'run_id': 'owned'}})
        clock[0] = 17.9
        await greeting.tick()
        assert len(sent) == 1
        clock[0] = 18.
        await greeting.tick()
        await greeting.tick()
        await greeting.maybe_start()
    asyncio.run(run())
    assert [event['type'] for event in sent] == ['workflow.start', 'workflow.cancel']


def test_greeting_expired_before_start_result_still_cancels_late_run():
    sent = []
    clock = [0.]
    async def send(event):
        sent.append(event)
    async def run():
        greeting = rtc_omni.Greeting(greeting_live(), send, clock=lambda: clock[0])
        await greeting.maybe_start()
        clock[0] = 19
        await greeting.tick()
        assert len(sent) == 1
        await greeting.observe({'type': 'workflow.result', 'request_id': greeting.request_id,
                                'result': {'run_id': 'late'}})
    asyncio.run(run())
    assert sent[-1]['type'] == 'workflow.cancel' and sent[-1]['run_id'] == 'late'


@pytest.mark.parametrize('record', [None, [], {'current': None}, {'current': []},
                                    {'current': {'text': None, 'rejected': False}},
                                    {'current': {'text': 4, 'rejected': False}},
                                    {'current': {'text': 'hello', 'rejected': True}}])
def test_greeting_ignores_invalid_and_rejected_transcription(record):
    sent = []
    async def send(event):
        sent.append(event)
    async def run():
        greeting = rtc_omni.Greeting(greeting_live(), send)
        await greeting.maybe_start()
        await greeting.observe({'type': 'workflow.result', 'request_id': greeting.request_id,
                                'result': {'run_id': 'owned'}})
        await greeting.observe({'type': 'input_audio_transcription.committed', 'record': record})
        assert not greeting.retired
    asyncio.run(run())
    assert len(sent) == 1


def test_greeting_cannot_complete_from_camera_observations():
    graph = rtc_omni.greeting_workflow()
    assert graph['bindings']['hello']['complete'] == {'done': 'hello'}
    assert graph['timeout_seconds'] > 18


@pytest.mark.parametrize('qualifier', ['今天', '这次', '这回', '现在'])
@pytest.mark.parametrize('skeleton', [
    '{time}我想喝{bean}。',
    '我{time}想喝{bean}。',
    '我想{time}喝{bean}。',
    '{time}，我选择{bean}。',
])
@pytest.mark.parametrize('bean', ['杏子红茶的豆子', '杏子红茶豆子', '这个杏子红茶的豆子'])
def test_temporal_qualifier_stays_inside_complete_unique_order(qualifier, skeleton, bean):
    live, chosen = selection_live()
    text = skeleton.format(time=qualifier, bean=bean)
    asyncio.run(say_to_selection(live, text, 'qualified-order'))
    assert chosen == ['ethiopia_bensa_natural_74158']


@pytest.mark.parametrize('text', [
    '我今天不想喝杏子红茶的豆子。',
    '我今天想喝杏子红茶的豆子？',
    '如果我今天想喝杏子红茶的豆子可以吗？',
    '我今天想喝杏子红茶还是平衡坚果的豆子。',
    '我今天想喝杏子红茶的豆子会不会苦？',
    '今天杏子红茶的豆子怎么样？',
    '他说我今天想喝杏子红茶的豆子。',
    '我想喝明天的杏子红茶豆子。',
])
def test_temporal_order_keeps_negative_comparison_and_question_boundaries(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'qualified-question'))
    assert not chosen


@pytest.mark.parametrize('heard', [True, False])
def test_confirmation_can_accept_only_completed_candidate(heard):
    live, chosen = selection_live()
    async def run():
        await say_to_selection(live, '杏子红茶风味如何？', 'ask')
        play_offer(live, complete=heard)
        await say_to_selection(live, '确认可以。', 'yes')
        await say_to_selection(live, '确认可以。', 'yes')
    asyncio.run(run())
    assert chosen == (['ethiopia_bensa_natural_74158'] if heard else [])


@pytest.mark.parametrize('text,blocked', [
    ('好嘞，杏子红茶，先把分享壶和滤杯摆好。', True),
    ('杏子红茶，接下来把分享壶和滤杯摆好。', True),
    ('杏子红茶，选好后先把分享壶和滤杯摆好。', False),
    ('一般建议杏子红茶用分享壶和滤杯，先摆好。', False),
    ('杏子红茶，先不要把分享壶和滤杯摆好。', False),
    ('杏子红茶，需要先把分享壶和滤杯摆好吗？', False),
])
def test_named_immediate_brew_setup_needs_committed_bean(text, blocked):
    live = gate_live()
    live.choosing_bean = True
    gate = rtc_omni.GuidanceGate()
    assert gate.allow(live, {**gate_event('response.utterance'), 'text': text}) is not blocked


def interrupt_owner(epoch=4, response='reply', utterance='unit'):
    return {'type': 'coffee.playback.interrupt', 'epoch': epoch,
            'response_id': response, 'utterance_id': utterance}


def playing_interruption():
    guard = rtc_omni.PlaybackInterruption()
    guard.observe({'type': 'session.ready', 'epoch': 4})
    guard.observe({'type': 'response.created', 'epoch': 4, 'response_id': 'reply'})
    guard.observe({'type': 'response.utterance', 'epoch': 4, 'response_id': 'reply'})
    guard.observe({'type': 'playback.started', 'epoch': 4, 'response_id': 'reply',
                   'utterance_id': 'unit'})
    return guard


def test_local_interruption_wire_fields_are_strict():
    assert rtc_omni.client_message(json.dumps(interrupt_owner())) == interrupt_owner()
    for changed in ({'epoch': True}, {'epoch': -1}, {'response_id': ''},
                    {'utterance_id': 'x' * 161}, {'new_url': 'ws://elsewhere'}):
        with pytest.raises(ValueError):
            rtc_omni.client_message(json.dumps({**interrupt_owner(), **changed}))


def committed_after_playback():
    return {'type': 'input_audio_transcription.committed',
            'source_identity': {'epoch': 4},
            'record': {'current': {'text': '等一下', 'end_sample': 3200, 'rejected': False}}}


def test_current_native_output_cancels_after_native_input_and_confirms_only_on_clear():
    guard = playing_interruption()
    sent, logs = [], []
    live = SimpleNamespace(active=True, log=lambda name, event: logs.append(event))
    greeting = SimpleNamespace(responses=set())
    async def send(event):
        sent.append(event)
    async def run():
        result = await guard.request(interrupt_owner(), live=live, greeting=greeting, send=send)
        assert not result['accepted'] and result['reason'] == 'awaiting_native_input'
        assert not sent
        result, handled = await guard.event(committed_after_playback(), live=live, greeting=greeting, send=send)
        assert result is None and not handled
        duplicate = await guard.request(interrupt_owner(), live=live, greeting=greeting, send=send)
        assert not duplicate['accepted']
        result, handled = await guard.event({'type': 'playback.clear', 'epoch': 5,
            'response_ids': ['reply']}, live=live, greeting=greeting, send=send)
        assert result['accepted'] and not handled
    asyncio.run(run())
    assert sent == [{'type': 'response.cancel', 'response_id': 'reply'}]
    assert sum(e['type'] == 'coffee.playback.interrupt.forwarded' for e in logs) == 1


@pytest.mark.parametrize('case', ['wrong_epoch', 'wrong_unit', 'wrong_response', 'new_output',
                                  'completed', 'cleared', 'error', 'inactive'])
def test_stale_interruption_cannot_cancel_new_or_inactive_output(case):
    guard = playing_interruption()
    request = interrupt_owner()
    sent = []
    live = SimpleNamespace(active=True, log=lambda *args: None)
    if case == 'wrong_epoch': request['epoch'] = 3
    if case == 'wrong_unit': request['utterance_id'] = 'forged'
    if case == 'wrong_response': request['response_id'] = 'old'
    if case == 'new_output': guard.observe({'type': 'response.utterance', 'epoch': 4, 'response_id': 'next'})
    if case == 'completed': guard.observe({**request, 'type': 'playback.completed'})
    if case == 'cleared': guard.observe({'type': 'playback.clear', 'epoch': 5})
    if case == 'error': guard.observe({'type': 'error'})
    if case == 'inactive': live.active = False
    async def send(event):
        sent.append(event)
    result = asyncio.run(guard.request(request, live=live,
                        greeting=SimpleNamespace(responses=set()), send=send))
    assert result['accepted'] is False and result['type'] == 'coffee.playback.interrupt.result'
    assert not sent


def test_owned_greeting_interruption_cancels_only_its_workflow():
    sent = []
    live = greeting_live()
    live.active = True
    live.log = lambda *args: None
    async def send(event):
        sent.append(event)
    async def run():
        greeting = rtc_omni.Greeting(live, send)
        greeting.run_id = 'owned-greeting'
        greeting.responses.add('reply')
        guard = playing_interruption()
        guard.observe(committed_after_playback())
        result = await guard.request(interrupt_owner(), live=live, greeting=greeting, send=send)
        assert result['accepted'] is False and result['reason'] == 'awaiting_native_clear'
    asyncio.run(run())
    assert len(sent) == 1
    assert sent[0]['type'] == 'workflow.cancel' and sent[0]['run_id'] == 'owned-greeting'


def test_blocked_voice_does_not_suppress_authoritative_native_clear():
    live = gate_live()
    gate = rtc_omni.GuidanceGate()
    gate.note_input(live, gate_event('input_audio_transcription.committed', '接下来怎么做？'))
    assert not gate.allow(live, gate_event('response.utterance'))
    assert gate.allow(live, gate_event('playback.clear'))
    assert gate.allow(live, gate_event('playback.completed'))


def test_native_speaking_without_new_committed_input_only_holds_locally():
    guard = playing_interruption()
    sent = []
    live = SimpleNamespace(active=True, log=lambda *args: None)
    async def send(event):
        sent.append(event)
    async def run():
        await guard.request(interrupt_owner(), live=live, greeting=SimpleNamespace(responses=set()), send=send)
        for state in ('speaking', 'finished', 'idle'):
            result, _ = await guard.event({'type': 'chat.state', 'epoch': 4,
                'response_id': 'reply', 'utterance_id': 'unit', 'input': state},
                live=live, greeting=SimpleNamespace(responses=set()), send=send)
            assert result is None
    asyncio.run(run())
    assert not sent


def test_new_speculative_candidate_prevents_cancelling_old_playback():
    guard = playing_interruption()
    sent = []
    live = SimpleNamespace(active=True, log=lambda *args: None)
    greeting = SimpleNamespace(responses=set())
    async def send(event):
        sent.append(event)
    async def run():
        await guard.request(interrupt_owner(), live=live, greeting=greeting, send=send)
        await guard.event({'type': 'response.created', 'epoch': 4, 'response_id': 'next'},
                          live=live, greeting=greeting, send=send)
        await guard.event(committed_after_playback(), live=live, greeting=greeting, send=send)
        assert not sent
        result, _ = await guard.event({'type': 'playback.clear', 'epoch': 5, 'response_ids': ['reply']},
                          live=live, greeting=greeting, send=send)
        assert result['accepted']
    asyncio.run(run())


@pytest.mark.parametrize('error,handled', [
    ('Cancellation targets a stale response', True),
    ('Different transport failure', False),
])
def test_only_expected_stale_cancel_error_is_consumed(error, handled):
    guard = playing_interruption()
    live = SimpleNamespace(active=True, log=lambda *args: None)
    greeting = SimpleNamespace(responses=set())
    async def send(event):
        pass
    async def run():
        guard.observe(committed_after_playback())
        await guard.request(interrupt_owner(), live=live, greeting=greeting, send=send)
        result, consumed = await guard.event({'type': 'error', 'message': error},
                            live=live, greeting=greeting, send=send)
        assert consumed is handled
        if handled:
            assert result['accepted'] is False
            assert result['reason'] == 'stale_native_response'
    asyncio.run(run())


def test_committed_audio_before_playback_onset_cannot_authorize_cancel():
    guard = playing_interruption()
    guard.onset_sample = 4000
    guard.observe(committed_after_playback())
    sent = []
    async def send(event):
        sent.append(event)
    result = asyncio.run(guard.request(interrupt_owner(),
        live=SimpleNamespace(active=True, log=lambda *args: None),
        greeting=SimpleNamespace(responses=set()), send=send))
    assert not result['accepted'] and not sent


def test_old_epoch_idless_clear_cannot_accept_pending_or_rewind_native_epoch():
    guard = playing_interruption()
    sent = []
    live = SimpleNamespace(active=True, log=lambda *args: None)
    greeting = SimpleNamespace(responses=set())
    async def send(event):
        sent.append(event)
    async def run():
        await guard.request(interrupt_owner(), live=live, greeting=greeting, send=send)
        active = guard.active
        pending = guard.pending
        result, handled = await guard.event({'type': 'playback.clear', 'epoch': 3},
                            live=live, greeting=greeting, send=send)
        assert result is None and handled is False
        assert guard.epoch == 4 and guard.active == active and guard.pending is pending
        assert not sent
    asyncio.run(run())


def test_completed_native_playback_retires_pending_without_accepting_interruption():
    guard = playing_interruption()
    sent = []
    live = SimpleNamespace(active=True, log=lambda *args: None)
    greeting = SimpleNamespace(responses=set())
    async def send(event):
        sent.append(event)
    async def run():
        await guard.request(interrupt_owner(), live=live, greeting=greeting, send=send)
        result, handled = await guard.event({**interrupt_owner(), 'type': 'playback.completed'},
                            live=live, greeting=greeting, send=send)
        assert result['accepted'] is False and result['reason'] == 'playback_completed'
        assert not handled and guard.pending is None and guard.active is None
        assert not sent
    asyncio.run(run())


def semantic_live():
    live, chosen = selection_live()
    live.bean_turn_version = 0
    live.bean_selection_lock = asyncio.Lock()
    async def begin(turn, epoch):
        async with live.bean_selection_lock:
            live.bean_turn_version += 1
            return live.bean_turn_version
    async def choose(identifier, *, epoch, turn, version):
        async with live.bean_selection_lock:
            if not live.active or epoch != live.epoch or version != live.bean_turn_version or not live.choosing_bean:
                return False
            chosen.append(identifier)
            live.selected_bean = next(b for b in rtc_omni.BEANS if b['id'] == identifier)
            live.choosing_bean = False
            return True
    live.selected_bean = None
    live.begin_bean_turn = begin
    live.choose_bean = choose
    return live, chosen


async def accepted_semantic_input(live, text, revision=12):
    await rtc_omni.committed(live, {'type': 'input_audio_transcription.committed', 'item_id': 'input-' + str(revision),
        'source_identity': {'epoch': 1, 'configuration_revision': 2, 'input_revision': revision},
        'record': {'current': {'text': text, 'rejected': False}}})


def native_selection_tool(text, revision=12, **args):
    return {'type': 'response.tool.call', 'call_id': 'native-call', 'name': 'choose_coffee_bean',
        'epoch': 1, 'configuration_revision': 2, 'input_revision': revision,
        'arguments': {'bean_id': 'ethiopia_bensa_natural_74158', 'transcript': text, 'evidence': text, **args}}


def test_native_semantic_fallback_commits_unseen_order_once_with_flat_identity():
    text = '给我冲杯杏子红茶产的那款，好不好？'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        assert not chosen and live.choosing_bean
        event = native_selection_tool(text)
        first, second = await asyncio.gather(rtc_omni.choose_from_tool(live, event), rtc_omni.choose_from_tool(live, event))
        assert first['accepted'] and second == first
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


@pytest.mark.parametrize('text', [
    '给我介绍杏子红茶产的那款，好不好？', '不要给我冲杯杏子红茶产的那款。',
    '如果给我冲杯杏子红茶产的那款，好不好？', '他说给我冲杯杏子红茶产的那款。',
    '“给我冲杯杏子红茶产的那款，好不好？”', '给我冲杯杏子红茶或者平衡坚果的。',
    '我选杏子红茶？', '给我冲杯杏子红茶产的会不会苦？', '确认可以。', '就这支。',
])
def test_semantic_tool_cannot_turn_questions_or_unbound_yes_into_orders(text):
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text))
        assert not result['accepted']
    asyncio.run(run())
    assert not chosen


@pytest.mark.parametrize('variant', ['old_input', 'wrong_epoch', 'no_identity', 'wrong_bean', 'fake_evidence', 'extra_turn'])
def test_semantic_tool_requires_native_current_identity_and_real_evidence(variant):
    text = '给我冲杯杏子红茶产的那款，好不好？'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        event = native_selection_tool(text)
        if variant == 'old_input': event['input_revision'] = 11
        if variant == 'wrong_epoch': event['epoch'] = 2
        if variant == 'no_identity': del event['configuration_revision']
        if variant == 'wrong_bean': event['arguments']['bean_id'] = 'brazil_daterra_honey_yellow_catuai'
        if variant == 'fake_evidence': event['arguments']['evidence'] = '我选择杏子红茶'
        if variant == 'extra_turn': event['arguments']['turn_id'] = 'fake'
        result = await rtc_omni.choose_from_tool(live, event)
        assert not result['accepted']
    asyncio.run(run())
    assert not chosen


def test_semantic_tool_uses_committed_asr_instead_of_rejecting_model_paraphrase():
    text = '给我冲杯杏子红茶产的那款，好不好？'
    live, chosen = semantic_live()

    async def run():
        await accepted_semantic_input(live, text)
        event = native_selection_tool(text)
        event['arguments']['transcript'] = '我想喝杏子红茶那款'
        result = await rtc_omni.choose_from_tool(live, event)
        assert result['accepted'] and result['reason'] == 'committed'

    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


def test_near_identical_asr_commits_are_deduplicated_before_state_progress(monkeypatch):
    from coffee_helper.domain import Coach, Phase

    monkeypatch.setattr(rtc_omni.rtc_relay, 'audit_voice_utterance', lambda *_args: None)
    coach = Coach()
    coach.phase = Phase.DISCARD
    published, logs = [], []

    async def publish():
        published.append(True)

    live = SimpleNamespace(
        active=True, choosing_bean=False, epoch=1, coach=coach,
        resume_needs_confirmation=False, publish=publish,
        log_voice_session=lambda event, **fields: logs.append((event, fields)),
    )

    async def run():
        await rtc_omni.committed(live, {
            'item_id': 'discard-a',
            'record': {'current': {'text': '好，我已经倒掉润纸水了，然后呢？', 'rejected': False}},
        })
        await rtc_omni.committed(live, {
            'item_id': 'discard-b',
            'record': {'current': {'text': '好，我已经倒了润纸水了，然后呢？', 'rejected': False}},
        })

    asyncio.run(run())
    assert live._omni_user_sequence == 1
    assert len(published) == 1
    assert any(event == 'omni_user_duplicate' and row['reason'] == 'duplicate_asr_commit'
               for event, row in logs)


def test_semantic_tool_old_response_after_new_committed_input_is_rejected():
    text = '给我冲杯杏子红茶产的那款，好不好？'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        await accepted_semantic_input(live, '我不想喝咖啡了。', revision=13)
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text))
        assert not result['accepted'] and result['reason'] == 'stale_input'
    asyncio.run(run())
    assert not chosen


def test_semantic_tool_declared_only_while_choosing():
    live = greeting_live()
    names = [tool['function']['name'] for tool in rtc_omni.configuration(live)['session']['tools']]
    assert names == ['coffee_state', 'choose_coffee_bean', 'restart_brew', 'confirm_brew_step', 'demonstrate_brew_step']
    live.choosing_bean = False
    names = [tool['function']['name'] for tool in rtc_omni.configuration(live)['session']['tools']]
    assert names == ['coffee_state', 'restart_brew', 'confirm_brew_step', 'rollback_brew_step', 'demonstrate_brew_step']


@pytest.mark.parametrize('change', ['new_input', 'closed', 'epoch'])
def test_semantic_tool_waiting_for_selection_lock_cannot_commit_after_change(change):
    text = '给我冲杯杏子红茶产的那款，好不好？'
    live, chosen = semantic_live()
    entered = asyncio.Event()
    release = asyncio.Event()
    original = live.choose_bean
    async def waiting_choice(*args, **kwargs):
        entered.set()
        await release.wait()
        return await original(*args, **kwargs)
    live.choose_bean = waiting_choice
    async def run():
        await accepted_semantic_input(live, text)
        task = asyncio.create_task(rtc_omni.choose_from_tool(live, native_selection_tool(text)))
        await entered.wait()
        if change == 'new_input':
            await accepted_semantic_input(live, '我不喝咖啡了。', revision=13)
        elif change == 'closed':
            live.active = False
        else:
            live.epoch += 1
        release.set()
        result = await task
        assert result['accepted'] is False
    asyncio.run(run())
    assert not chosen


def test_semantic_tool_different_bean_replay_does_not_replace_commit():
    text = '给我冲杯杏子红茶产的那款，好不好？'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        accepted = await rtc_omni.choose_from_tool(live, native_selection_tool(text))
        assert accepted['accepted']
        conflict = await rtc_omni.choose_from_tool(live, native_selection_tool(text, bean_id='brazil_daterra_honey_yellow_catuai'))
        assert not conflict['accepted'] and conflict['reason'] == 'conflicting_replay'
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


def test_semantic_tool_accepts_only_verbatim_punctuation_normalization():
    text = '麻烦给我冲一杯杏子红茶产的那款，好不好？'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        event = native_selection_tool(text)
        event['arguments']['transcript'] = '麻烦给我冲一杯杏子红茶产的那款,好不好'
        event['arguments']['evidence'] = event['arguments']['transcript']
        result = await rtc_omni.choose_from_tool(live, event)
        assert result['accepted']
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


def test_semantic_fallback_cannot_reuse_native_tuple_from_previous_socket():
    text = '麻烦给我冲一杯杏子红茶产的那款，好不好？'
    live, chosen = semantic_live()
    previous, current = object(), object()
    async def run():
        await rtc_omni.committed(live, {
            'type': 'input_audio_transcription.committed', 'item_id': 'old-socket',
            'source_identity': {'epoch': 1, 'configuration_revision': 2, 'input_revision': 12},
            'record': {'current': {'text': text, 'rejected': False}},
        }, connection=previous)
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text), connection=current)
        assert not result['accepted'] and result['reason'] == 'stale_input'
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text), connection=previous)
        assert result['accepted']
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


@pytest.mark.parametrize('text', [
    '请朗读给我冲杯杏子红茶这句话',
    '把给我冲杯杏子红茶这几个字写下来',
    '举例：给我冲杯杏子红茶',
    '昨天我想喝杏子红茶，今天想聊聊天',
    '我以前想喝杏子红茶的豆子',
    '复述：麻烦给我冲一杯杏子红茶产的那款，好不好？',
    '他昨天说给我冲一杯杏子红茶',
])
def test_semantic_tool_full_transcript_rejects_meta_and_historical_orders(text):
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        event = native_selection_tool(text)
        event['arguments']['evidence'] = '给我冲杯杏子红茶' if '给我冲杯杏子红茶' in text else text
        result = await rtc_omni.choose_from_tool(live, event)
        assert not result['accepted']
    asyncio.run(run())
    assert not chosen


@pytest.mark.parametrize('prefix', ['麻烦', '能麻烦你', '请', '今天', '嗯，麻烦', '麦麦，请'])
def test_semantic_order_allows_bounded_polite_main_utterance_prefix(prefix):
    text = prefix + '给我冲一杯杏子红茶产的那款，好不好？'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text))
        assert result['accepted']
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


class _ScriptedSocket:
    def __init__(self, messages):
        self.messages = list(messages)
        self.sent = []
        self.closed = False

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
        self.socket.closed = True
        return False


@pytest.mark.parametrize(('last', 'expected'), [('response.audio.delta', True), ('error', False)])
def test_warm_prefix_sends_the_real_stage_configuration_and_warms_greeting(monkeypatch, last, expected):
    import io
    from PIL import Image
    validate_jpeg = rtc_omni.validate_jpeg
    socket = _ScriptedSocket([
        json.dumps({'type': 'session.created', 'epoch': 1}),
        json.dumps({'type': 'session.updated'}),
        json.dumps({'type': 'session.ready', 'epoch': 1}),
        json.dumps({'type': last, 'epoch': 1, 'message': 'warmup',
                    'response_id': 'workflow-warmup', 'audio': 'AA=='}),
    ])
    seen = {}

    def connect(endpoint, **kwargs):
        seen['endpoint'] = endpoint
        seen['kwargs'] = kwargs
        return _ScriptedConnect(socket)

    monkeypatch.setattr(rtc_omni, 'connect', connect)
    assert asyncio.run(rtc_omni.warm_prefix('ws://omni.test/v1/realtime')) is expected
    live = SimpleNamespace(omni_video=True, omni_stage=True, choosing_bean=True,
                           selected_bean=None, epoch=1, coach=Coach(Recipe()))
    assert seen['endpoint'] == 'ws://omni.test/v1/realtime'
    assert seen['kwargs'] == {
        'proxy': None, 'compression': None, 'max_size': 3 * 1024 * 1024,
        'additional_headers': rtc_omni.omni_headers() or None,
        'open_timeout': 5, 'close_timeout': 2,
    }
    assert socket.sent[0] == rtc_omni.configuration(live)
    assert socket.sent[0]['session']['video_enabled'] is True
    assert len(socket.sent[0]['session']['workflows']) == 2
    assert 'coffee-paper-clarify' not in {item['id'] for item in socket.sent[0]['session']['workflows']}
    assert [tool['function']['name'] for tool in socket.sent[0]['session']['tools']] == [
        'coffee_state', 'choose_coffee_bean', 'restart_brew', 'confirm_brew_step', 'demonstrate_brew_step']
    frame = socket.sent[1]
    assert frame['type'] == 'input_video_frame.append' and frame['capture_us'] == 0
    image = base64.b64decode(frame['jpeg'])
    validate_jpeg(image)
    with Image.open(io.BytesIO(image)) as picture:
        assert picture.format == 'JPEG' and picture.size == (64, 36)
    assert rtc_omni.client_message(json.dumps(frame)) == frame
    warm_audio = socket.sent[2]
    assert warm_audio['type'] == 'input_audio_buffer.append' and warm_audio['start_sample'] == 0
    assert base64.b64decode(warm_audio['audio']) == bytes(640)
    assert warm_audio['playback_reference'] == warm_audio['audio']
    assert socket.sent[3] == {'type': 'workflow.start', 'workflow_id': 'coffee-greeting',
                              'request_id': 'coffee-stage-warmup'}
    assert socket.closed is True


def test_platform_warm_prefix_uses_json_without_legacy_media(monkeypatch):
    socket = _ScriptedSocket([
        json.dumps({'type': 'session.created', 'epoch': 0,
                    'capabilities': {'wmp2': True, 'output_media': ['json']}}),
        json.dumps({'type': 'session.updated', 'epoch': 1, 'ready': False}),
        json.dumps({'type': 'session.ready', 'epoch': 1, 'media_protocol': 'wmp2'}),
        *[json.dumps({'type': 'clock.sync.ack', 'client_send_wall_ms': 1234567 + index,
                      'server_recv_wall_ms': 1234568 + index,
                      'server_send_wall_ms': 1234569 + index}) for index in range(5)],
        json.dumps({'type': 'response.audio.delta', 'epoch': 2,
                    'response_id': 'workflow-warmup', 'audio': 'AA=='}),
    ])
    ticket = object()

    async def fetch_client_secret():
        return ticket

    monkeypatch.setattr(rtc_omni.omni_platform, 'fetch_client_secret', fetch_client_secret)
    monkeypatch.setattr(rtc_omni.time, 'time', lambda: 1234.567)
    monkeypatch.setattr(
        rtc_omni, '_platform_connect',
        lambda value: _ScriptedConnect(socket) if value is ticket else None,
    )

    assert asyncio.run(rtc_omni.warm_prefix()) is True
    assert socket.sent[0] == rtc_omni.wmp2_session_init(video_enabled=False)
    assert socket.sent[1]['type'] == 'session.update'
    assert socket.sent[1]['session']['video_enabled'] is False
    assert socket.sent[1]['session']['output_media'] == 'json'
    bootstraps = [event for event in socket.sent
                  if event['type'] == 'input_video_frame.append']
    assert bootstraps == []
    assert socket.sent[2:7] == [
        {'type': 'clock.sync', 'client_send_wall_ms': 1234567 + index}
        for index in range(5)
    ]
    assert socket.sent[-1] == {
        'type': 'workflow.start', 'workflow_id': 'coffee-greeting',
        'request_id': 'coffee-stage-warmup',
    }


def test_warm_prefix_returns_false_on_connection_failure_and_timeout(monkeypatch):
    def refuse(*args, **kwargs):
        raise ConnectionError('refused')

    monkeypatch.setattr(rtc_omni, 'connect', refuse)
    endpoint = 'ws://omni.test/v1/realtime'
    assert asyncio.run(rtc_omni.warm_prefix(endpoint, timeout=0.2)) is False

    class Hang:
        async def __aenter__(self):
            await asyncio.sleep(5)
            return self

        async def __aexit__(self, *args):
            return False

    monkeypatch.setattr(rtc_omni, 'connect', lambda *args, **kwargs: Hang())
    assert asyncio.run(rtc_omni.warm_prefix(endpoint, timeout=0.05)) is False

    async def cancelled():
        task = asyncio.create_task(rtc_omni.warm_prefix(endpoint))
        await asyncio.sleep(0)
        task.cancel()
        return await task

    assert asyncio.run(cancelled()) is False


@pytest.mark.parametrize('ending', ['', '。', '！', '，好不好？'])
def test_semantic_directive_terminal_punctuation_preserves_request(ending):
    text = '麻烦给我冲一杯杏子红茶产的那款' + ending
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text))
        assert result['accepted']
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


@pytest.mark.parametrize('value,age,accepted', [
    ('unknown', 0, True),
    ('no', 0, False),
    ('yes', 0, False),
    ('no', 15, True),
])
def test_native_stage_uses_explicit_prep_report_when_visual_proof_is_unavailable(value, age, accepted):
    from coffee_helper.domain import Coach, Phase

    coach = Coach()
    coach.phase = Phase.PAPER
    live = SimpleNamespace(coach=coach, omni_stage=True, omni_preparation_override=None,
                           omni_visual={'received': rtc_omni.time.monotonic() - age,
                                        'proof': {'facts': {'paper_seated': value}, 'source_t': 5}})
    assert rtc_omni.accept_step_report(live, 'paper_placed', turn_id='turn', round_number=None) is accepted
    assert coach.phase == (Phase.RINSE if accepted else Phase.PAPER)
    assert live.omni_preparation_override == ('rinse' if accepted else None)
    if accepted:
        assert coach.observed_steps['paper'] == 'user_confirmed'


def test_barge_in_after_heard_bean_name_arms_offer_for_short_confirmation():
    live, chosen = selection_live()
    conn = object()

    async def run():
        src = {'epoch': 1, 'configuration_revision': 1, 'input_revision': 3}
        await rtc_omni.committed(live, {
            'type': 'input_audio_transcription.committed',
            'item_id': 'ask', 'turn_id': 'ask-turn',
            'source_identity': src,
            'record': {'current': {'text': '我不想听，快一点帮我选一个吧。', 'rejected': False}},
        }, connection=conn)
        rtc_omni.note_bean_output(live, {
            'type': 'response.utterance', 'utterance_id': 'rec-0', 'response_id': 'rec-resp',
            'source_identity': src,
            'text': '那我帮你推荐一款，想要清爽明亮口感的话，试试柑橘绿茶怎么样？',
        }, conn)
        # Early barge-in before bean name is spoken must NOT arm the offer.
        rtc_omni.note_bean_output(live, {
            'type': 'playback.ack', 'utterance_id': 'rec-0', 'played_samples': 12000,
        }, conn)
        rtc_omni.note_bean_output(live, {
            'type': 'playback.clear', 'response_ids': ['rec-resp'], 'reason': 'direct_media_interrupt',
        }, conn)
        assert live._omni_bean_offer is None

        # Replay recommendation and barge in AFTER bean name has played (~5.6s = 135000 samples).
        rtc_omni.note_bean_output(live, {
            'type': 'response.utterance', 'utterance_id': 'rec-1', 'response_id': 'rec-resp-2',
            'source_identity': src,
            'text': '那我帮你推荐一款，想要清爽明亮口感的话，试试柑橘绿茶怎么样？',
        }, conn)
        rtc_omni.note_bean_output(live, {
            'type': 'playback.ack', 'utterance_id': 'rec-1', 'played_samples': 135000,
        }, conn)
        rtc_omni.note_bean_output(live, {
            'type': 'playback.clear', 'response_ids': ['rec-resp-2'], 'reason': 'direct_media_interrupt',
        }, conn)
        assert live._omni_bean_offer is not None
        assert live._omni_bean_offer['bean_id'] == 'ethiopia_bensa_washed_74158'
        await rtc_omni.committed(live, {
            'type': 'input_audio_transcription.committed',
            'item_id': 'yes-barge', 'turn_id': 'yes-barge-turn',
            'source_identity': {'epoch': 1, 'configuration_revision': 1, 'input_revision': 4},
            'record': {'current': {'text': '好，就这个。', 'rejected': False}},
        }, connection=conn)

    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_washed_74158']


def test_workflow_discard_rinse_guidance_is_not_blocked_by_guidance_gate():
    from coffee_helper.domain import Coach, Phase

    coach = Coach()
    coach.phase = Phase.DISCARD
    live = SimpleNamespace(
        coach=coach, choosing_bean=False, omni_stage=True, epoch=1,
        selected_bean={'id': 'ethiopia_bensa_washed_74158', 'name': '柑橘绿茶'},
        _omni_latest_input={},
    )
    gate = rtc_omni.GuidanceGate()
    wf_ev = {
        'type': 'response.utterance', 'epoch': 1,
        'response_id': 'workflow-discard-1', 'utterance_id': 'workflow-discard-1-0',
        'text': '润纸水倒掉了，把滤杯重新架回分享壶上就好。',
    }
    assert gate.allow(live, wf_ev) is True
    assert 'workflow-discard-1' not in gate.blocked
    assert gate.recovery_required is False
    # Even non-workflow conversational phrasing with return-dripper imperative is allowed,
    # whereas an unverified full completion claim stays blocked.
    assert rtc_omni.unverified_skip(live, '润纸水倒掉了，把滤杯重新架回分享壶上就好。') is False
    assert rtc_omni.unverified_skip(live, '润纸水倒好了，滤杯也放回去了。') is True


def test_idle_checkin_workflow_fits_within_max_loaded_workflows():
    from coffee_helper import omni_brew_workflow
    from coffee_helper.domain import Coach, Recipe

    live = SimpleNamespace(omni_video=True, omni_stage=True, choosing_bean=True,
                           selected_bean=None, epoch=1, coach=Coach(Recipe()))
    brew_defs = omni_brew_workflow.single_node_workflow_definitions(recipe=live.coach.recipe)
    cfg = rtc_omni.configuration(live, brew_definitions=brew_defs, include_idle_checkin=True)
    workflows = cfg['session']['workflows']
    ids = [wf['id'] for wf in workflows]
    assert len(workflows) <= 16
    assert rtc_omni.IDLE_CHECKIN_WORKFLOW_ID in ids
    assert 'coffee-greeting' in ids


def test_idle_checkin_pauses_brew_prompts_after_5s_and_confirms_paper_and_rinse():
    from coffee_helper import omni_brew_workflow, omni_preparation
    from coffee_helper.domain import Coach, Phase, Recipe

    now = [100.0]
    sent = []

    async def send(event):
        sent.append(event)

    async def apply_visual(_state):
        return None

    coach = Coach(Recipe())
    coach.phase = Phase.PAPER
    live = SimpleNamespace(
        id='cup-idle', epoch=1, active=True, choosing_bean=False, omni_stage=True,
        omni_video=True, selected_bean={'id': 'brazil_daterra_honey_yellow_catuai', 'name': '平衡坚果'},
        coach=coach, _omni_user_sequence=1, omni_workflow_paused=False,
        apply_omni_visual_state=apply_visual,
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
        log=lambda *_a, **_kw: None,
    )
    conn = object()
    brew = omni_brew_workflow.BrewWorkflow(live, send, clock=lambda: now[0], single_node=True)
    checkin = rtc_omni.IdleCheckin(live, conn, send, brew=brew, clock=lambda: now[0])

    async def run():
        # Start visual paper workflow
        await brew.observe({'type': 'session.ready'})
        await checkin.observe({'type': 'session.ready'})
        await brew.tick(greeting_done=True, camera_t=1.0)
        start_req = sent[-1]['request_id']
        await brew.observe({
            'type': 'workflow.result', 'request_id': start_req,
            'result': {'workflow_id': 'coffee-live-guide-paper', 'run_id': 'wf-paper-1', 'state': 'running'},
        })
        # Prime phase tracking at t=100
        await checkin.tick(ready=True, greeting_clear=True)
        assert checkin.state == 'idle'
        # At 2.5s silence -> still idle
        now[0] = 102.5
        await checkin.tick(ready=True, greeting_clear=True)
        assert checkin.state == 'idle'
        # At 3.1s silence -> pauses brew workflow first (3s progress check)
        now[0] = 103.1
        await checkin.tick(ready=True, greeting_clear=True)
        assert checkin.state == 'pausing_brew'
        assert sent[-1]['type'] == 'workflow.pause'
        assert sent[-1]['run_id'] == 'wf-paper-1'
        pause_req = sent[-1]['request_id']

        # Pause ack arrives -> immediately starts coffee-idle-checkin
        pause_ev = {
            'type': 'workflow.result', 'request_id': pause_req,
            'result': {'run_id': 'wf-paper-1', 'workflow_id': 'coffee-live-guide-paper', 'status': 'paused'},
        }
        await brew.observe(pause_ev)
        await checkin.observe(pause_ev)
        assert checkin.state == 'starting'
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == rtc_omni.IDLE_CHECKIN_WORKFLOW_ID
        start_checkin_req = sent[-1]['request_id']

        # Checkin starts, calls coffee_state via GuidanceGate (even if prior user turn had terminal!), and speaks
        await checkin.observe({
            'type': 'workflow.result', 'request_id': start_checkin_req,
            'result': {'run_id': 'wf-checkin-1', 'workflow_id': rtc_omni.IDLE_CHECKIN_WORKFLOW_ID, 'state': 'running'},
        })
        await checkin.observe({
            'type': 'workflow.guidance', 'run_id': 'wf-checkin-1',
            'status': 'published', 'response_id': 'workflow-checkin-r1',
        })
        gate = rtc_omni.GuidanceGate()
        prior_src = {'epoch': 1, 'configuration_revision': 1, 'input_revision': 1}
        gate.terminal[(rtc_omni.source_key(prior_src), id(conn))] = {'terminal': True, 'reason': 'prior_turn'}
        tool_res = await gate.dispatch_tool(live, {
            'type': 'response.tool.call', 'name': 'coffee_state', 'arguments': {},
            'response_id': 'workflow-checkin-r1', 'source_identity': prior_src,
        }, connection=conn)
        assert tool_res['phase'] == 'paper'
        assert '滤纸' in tool_res['checkin_prompt']

        # Playback completes -> arms clarification offer, cancels check-in, resumes brew
        now[0] = 108.5
        await checkin.observe({
            'type': 'workflow.guidance', 'run_id': 'wf-checkin-1',
            'status': 'delivered', 'response_id': 'workflow-checkin-r1',
        })
        assert checkin.state == 'cancelling'
        assert sent[-1]['type'] == 'workflow.cancel'
        assert sent[-1]['run_id'] == 'wf-checkin-1'
        cancel_req = sent[-1]['request_id']
        assert live._omni_prep_offer['action'] == 'paper_placed'
        assert live._omni_prep_offer['clarification'] is True

        # Cancel ack -> resumes paused paper visual workflow
        await checkin.observe({
            'type': 'workflow.result', 'request_id': cancel_req,
            'result': {'run_id': 'wf-checkin-1', 'status': 'cancelled'},
        })
        assert checkin.state == 'idle'
        assert sent[-1]['type'] == 'workflow.resume'
        assert sent[-1]['run_id'] == 'wf-paper-1'
        resume_req = sent[-1]['request_id']
        await brew.observe({
            'type': 'workflow.result', 'request_id': resume_req,
            'result': {'run_id': 'wf-paper-1', 'status': 'running'},
        })

        # Short affirmative reply after proactive paper check-in confirms paper_placed!
        live._omni_user_sequence = 2
        assert omni_preparation.report(live, '嗯，好了。', conn) == ('paper_placed', None)

        # Verify persistent follow-up prompt in RINSE phase after another silence window
        coach.phase = Phase.RINSE
        now[0] = 110.0
        await checkin.tick(ready=True, greeting_clear=True)
        assert checkin.phase_attempts == 0
        now[0] = 115.2
        await checkin.tick(ready=True, greeting_clear=True)
        assert checkin.phase_attempts == 1
        assert '润湿' in rtc_omni.checkin_prompt_for(live, attempt=1)
        assert '润湿好了' in rtc_omni.checkin_prompt_for(live, attempt=2)
        # User starts speaking -> immediately retires check-in and resumes brew
        await checkin.observe({'type': 'chat.state', 'input': 'speaking'})
        assert checkin.state == 'idle'
        assert checkin.phase_attempts == 0

        # Wait (bloom) phase never triggers proactive check-in
        coach.phase = Phase.WAIT
        now[0] = 130.0
        await checkin.tick(ready=True, greeting_clear=True)
        now[0] = 150.0
        await checkin.tick(ready=True, greeting_clear=True)
        assert checkin.state == 'idle'

    asyncio.run(run())


def test_idle_checkin_does_not_self_cancel_when_utterance_precedes_published():
    from coffee_helper.domain import Coach, Phase, Recipe

    now = [200.0]
    sent = []

    async def send(event):
        sent.append(event)

    coach = Coach(Recipe())
    coach.phase = Phase.PAPER
    live = SimpleNamespace(
        id='cup-order', epoch=1, active=True, choosing_bean=False, omni_stage=True,
        omni_video=True, selected_bean={'id': 'brazil_daterra_honey_yellow_catuai', 'name': '平衡坚果'},
        coach=coach, _omni_user_sequence=1, omni_workflow_paused=False,
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
        log=lambda *_a, **_kw: None,
    )
    checkin = rtc_omni.IdleCheckin(live, object(), send, brew=None, clock=lambda: now[0])

    async def run():
        await checkin.observe({'type': 'session.ready'})
        await checkin.tick(ready=True, greeting_clear=True)
        now[0] = 205.2
        await checkin.tick(ready=True, greeting_clear=True)
        req_id = sent[-1]['request_id']
        await checkin.observe({
            'type': 'workflow.result', 'request_id': req_id,
            'result': {'run_id': 'wf-ci-order', 'workflow_id': rtc_omni.IDLE_CHECKIN_WORKFLOW_ID, 'state': 'running'},
        })
        # Upstream emits response.utterance + audio BEFORE workflow.guidance(published) + response.done
        await checkin.observe({
            'type': 'response.utterance', 'response_id': 'workflow-r-order',
            'utterance_id': 'workflow-r-order-0', 'text': '滤纸放进滤杯了吗？',
        })
        await checkin.observe({'type': 'response.audio.delta', 'response_id': 'workflow-r-order'})
        await checkin.observe({
            'type': 'workflow.guidance', 'run_id': 'wf-ci-order',
            'status': 'published', 'response_id': 'workflow-r-order',
        })
        await checkin.observe({'type': 'response.done', 'response_id': 'workflow-r-order'})
        # Must stay running until actual playback completes (NO premature cancel!)
        assert checkin.state == 'running'
        assert not any(ev['type'] == 'workflow.cancel' for ev in sent)
        # Only after playback.completed does it cancel cleanly
        await checkin.observe({'type': 'playback.started', 'response_id': 'workflow-r-order'})
        await checkin.observe({
            'type': 'playback.completed', 'response_id': 'workflow-r-order',
            'utterance_id': 'workflow-r-order-0',
        })
        assert checkin.state == 'cancelling'
        assert sent[-1]['type'] == 'workflow.cancel'

    asyncio.run(run())


def test_brew_done_announces_after_qa_finishes_playing():
    from coffee_helper.domain import Coach, Phase, Recipe

    now = [300.0]
    sent = []

    async def send(event):
        sent.append(event)

    coach = Coach(Recipe())
    coach.phase = Phase('drawdown')
    live = SimpleNamespace(
        id='cup-done', epoch=1, active=True, choosing_bean=False, omni_stage=True,
        omni_video=True, selected_bean={'id': 'brazil_daterra_honey_yellow_catuai', 'name': '平衡坚果'},
        coach=coach, _omni_user_sequence=1, omni_workflow_paused=False,
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
        log=lambda *_a, **_kw: None,
    )
    checkin = rtc_omni.IdleCheckin(live, object(), send, brew=None, clock=lambda: now[0])

    async def run():
        await checkin.observe({'type': 'session.ready'})
        await checkin.tick(ready=True, greeting_clear=True)
        # Bearista is answering a Q&A when finish completes visually -> phase becomes DONE
        await checkin.observe({'type': 'chat.state', 'output': 'speaking'})
        await checkin.observe({'type': 'playback.started', 'response_id': 'qa-resp'})
        coach.phase = Phase.DONE
        now[0] = 310.0
        await checkin.tick(ready=True, greeting_clear=True)
        now[0] = 320.0
        await checkin.tick(ready=True, greeting_clear=True)
        # Must NOT interrupt ongoing Q&A
        assert sent == []
        # Q&A finishes speaking at t=330.0
        now[0] = 330.0
        await checkin.observe({'type': 'playback.completed', 'response_id': 'qa-resp'})
        await checkin.observe({'type': 'chat.state', 'output': 'idle'})
        # 0.9s later -> triggers brew-done announcement via coffee-idle-checkin
        now[0] = 330.9
        await checkin.tick(ready=True, greeting_clear=True)
        assert len(sent) == 1
        assert sent[0]['type'] == 'workflow.start'
        assert sent[0]['workflow_id'] == rtc_omni.IDLE_CHECKIN_WORKFLOW_ID
        prompt = rtc_omni.checkin_prompt_for(live)
        assert prompt and '平衡坚果' in prompt and '冲煮完成' in prompt
        # Once delivered, never repeats for the same cup
        req = sent[0]['request_id']
        await checkin.observe({
            'type': 'workflow.result', 'request_id': req,
            'result': {'run_id': 'wf-done-1', 'workflow_id': rtc_omni.IDLE_CHECKIN_WORKFLOW_ID, 'state': 'running'},
        })
        await checkin.observe({
            'type': 'workflow.guidance', 'run_id': 'wf-done-1',
            'status': 'delivered', 'response_id': 'workflow-done-r1',
        })
        cancel_req = sent[-1]['request_id']
        await checkin.observe({
            'type': 'workflow.result', 'request_id': cancel_req,
            'result': {'run_id': 'wf-done-1', 'status': 'cancelled'},
        })
        assert checkin.state == 'idle'
        assert rtc_omni.checkin_prompt_for(live) is None
        now[0] = 350.0
        await checkin.tick(ready=True, greeting_clear=True)
        assert len(sent) == 2  # only the initial start + cancel, no repeat

    asyncio.run(run())


def test_confirm_brew_step_idempotently_accepts_recently_visual_completed_step():
    from coffee_helper.domain import Coach, Phase, Recipe

    coach = Coach(Recipe())
    coach.phase = Phase('first_pour')
    conn = object()
    src = {'epoch': 1, 'configuration_revision': 1, 'input_revision': 9}
    live = SimpleNamespace(
        id='cup-idemp', epoch=1, active=True, choosing_bean=False, omni_stage=True,
        stage_live=True, omni_video=True,
        selected_bean={'id': 'brazil_daterra_honey_yellow_catuai', 'name': '平衡坚果'},
        coach=coach, _omni_user_sequence=1, omni_workflow_paused=False,
        _omni_latest_input={'key': rtc_omni.source_key(src), 'connection': conn, 'epoch': 1,
                            'turn': 'omni:t9', 'text': '好，我已经倒好咖啡粉了。',
                            'step_scope': (conn, 1, 'grounds', 0.0, 0)},
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
        log_voice_session=lambda *_a, **_kw: None,
    )
    result = asyncio.run(rtc_omni.confirm_from_tool(live, {
        'type': 'response.tool.call', 'call_id': 'c1', 'name': 'confirm_brew_step',
        'arguments': {'action': 'grounds_added'}, 'source_identity': src,
    }, connection=conn))
    assert result['accepted'] is True
    assert result['reason'] == 'already_confirmed'
    assert '第一段注水' in result['next_instruction']


def test_idle_checkin_exits_immediately_on_unpublished_silence_without_stalling_vision():
    from coffee_helper import omni_brew_workflow
    from coffee_helper.domain import Coach, Phase, Recipe

    now = [400.0]
    sent = []

    async def send(event):
        sent.append(event)

    async def apply_visual(_state):
        return None

    coach = Coach(Recipe())
    coach.phase = Phase.DRIPPER
    live = SimpleNamespace(
        id='cup-sil', epoch=1, active=True, choosing_bean=False, omni_stage=True,
        omni_video=True, selected_bean={'id': 'ethiopia_bensa_washed_74158', 'name': '柑橘绿茶'},
        coach=coach, _omni_user_sequence=1, omni_workflow_paused=False,
        apply_omni_visual_state=apply_visual,
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
        log=lambda *_a, **_kw: None,
    )
    brew = omni_brew_workflow.BrewWorkflow(live, send, clock=lambda: now[0], single_node=True)
    checkin = rtc_omni.IdleCheckin(live, object(), send, brew=brew, clock=lambda: now[0])

    async def run():
        await brew.observe({'type': 'session.ready'})
        await checkin.observe({'type': 'session.ready'})
        await brew.tick(greeting_done=True, camera_t=1.0)
        await brew.observe({
            'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
            'result': {'workflow_id': 'coffee-live-guide', 'run_id': 'wf-setup-1', 'state': 'running'},
        })
        await checkin.tick(ready=True, greeting_clear=True)
        now[0] = 405.2
        await checkin.tick(ready=True, greeting_clear=True)
        pause_ev = {
            'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
            'result': {'run_id': 'wf-setup-1', 'workflow_id': 'coffee-live-guide', 'status': 'paused'},
        }
        await brew.observe(pause_ev)
        await checkin.observe(pause_ev)
        await checkin.observe({
            'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
            'result': {'run_id': 'wf-ci-sil', 'workflow_id': rtc_omni.IDLE_CHECKIN_WORKFLOW_ID, 'state': 'running'},
        })
        # Upstream emits guidance ready -> response.silence without published/response_id
        await checkin.observe({'type': 'workflow.guidance', 'run_id': 'wf-ci-sil', 'status': 'ready'})
        await checkin.observe({'type': 'response.silence'})
        assert checkin.state == 'cancelling'
        assert sent[-1]['type'] == 'workflow.cancel'
        assert sent[-1]['run_id'] == 'wf-ci-sil'
        await checkin.observe({
            'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
            'result': {'run_id': 'wf-ci-sil', 'status': 'cancelled'},
        })
        assert checkin.state == 'idle'
        assert sent[-1]['type'] == 'workflow.resume'
        assert sent[-1]['run_id'] == 'wf-setup-1'

    asyncio.run(run())


def test_modifier_de_bean_order_and_workflow_checkin_offer_confirm():
    from coffee_helper.domain import Coach, Recipe

    assert rtc_omni.bean_ids_in('嗯，我想喝水洗的埃塞俄比亚。') == ['ethiopia_bensa_washed_74158']
    assert rtc_omni.bean_ids_in('我想喝日晒的埃塞俄比亚') == ['ethiopia_bensa_natural_74158']
    assert rtc_omni.bean_ids_in('我想喝蜜处理的巴西') == ['brazil_daterra_honey_yellow_catuai']
    # Conjunction keeps Ethiopia ambiguous!
    assert len(rtc_omni.bean_ids_in('水洗和日晒的埃塞俄比亚有什么区别？')) == 2
    assert len(rtc_omni.bean_ids_in('我想喝埃塞俄比亚')) == 2

    chosen = []
    marker = object()

    async def choose_bean(bean_id, **_kwargs):
        chosen.append(bean_id)
        live.choosing_bean = False
        live.selected_bean = {'id': bean_id, 'name': '柑橘绿茶'}
        return True

    live = SimpleNamespace(
        id='cup-bean-de', epoch=1, active=True, choosing_bean=True, omni_stage=True,
        selected_bean=None, bean_proposal=None, bean_selection_revision=0,
        coach=Coach(Recipe()), choose_bean=choose_bean,
        log_voice_session=lambda *_a, **_kw: None,
        log=lambda *_a, **_kw: None,
    )

    async def run_direct():
        await rtc_omni.committed(live, {
            'type': 'input_audio_transcription.committed',
            'item_id': 'u-washed-de',
            'source_identity': {'epoch': 2, 'configuration_revision': 2, 'input_revision': 15},
            'record': {'current': {'text': '嗯，我想喝水洗的埃塞俄比亚。', 'rejected': False}},
        }, connection=marker)
        assert chosen == ['ethiopia_bensa_washed_74158']
        assert live.choosing_bean is False

    asyncio.run(run_direct())

    # Proactive IdleCheckin workflow asking "就选柑橘绿茶吗？" arms _omni_bean_offer so "啊，对。" confirms!
    chosen.clear()
    live.choosing_bean = True
    live.selected_bean = None
    live._omni_user_sequence = 2
    live._omni_latest_input_key = (2, 2, 15)
    rtc_omni.note_bean_output(live, {
        'type': 'response.utterance',
        'response_id': 'workflow-checkin-bean-1',
        'utterance_id': 'workflow-checkin-bean-1-0',
        'text': '就选柑橘绿茶吗？',
    }, connection=marker)
    rtc_omni.note_bean_output(live, {
        'type': 'playback.completed',
        'response_id': 'workflow-checkin-bean-1',
        'utterance_id': 'workflow-checkin-bean-1-0',
    }, connection=marker)
    assert getattr(live, '_omni_bean_offer', None) is not None
    assert live._omni_bean_offer['bean_id'] == 'ethiopia_bensa_washed_74158'

    async def run_yes():
        await rtc_omni.committed(live, {
            'type': 'input_audio_transcription.committed',
            'item_id': 'u-yes-after-checkin',
            'source_identity': {'epoch': 3, 'configuration_revision': 2, 'input_revision': 16},
            'record': {'current': {'text': '啊，对。', 'rejected': False}},
        }, connection=marker)
        assert chosen == ['ethiopia_bensa_washed_74158']
        assert live.choosing_bean is False

    asyncio.run(run_yes())


def test_bare_ordinal_bean_choice_and_multi_unit_checkin_do_not_cut_off():
    from coffee_helper.domain import Coach, Recipe

    # 1. "嗯，第一款吧。" immediately commits washed Ethiopia without needing a second turn
    chosen = []
    marker = object()

    async def choose_bean(bean_id, **_kwargs):
        chosen.append(bean_id)
        live.choosing_bean = False
        live.selected_bean = {'id': bean_id, 'name': '水洗埃塞俄比亚'}
        return True

    live = SimpleNamespace(
        id='cup-ordinal', epoch=1, active=True, choosing_bean=True, omni_stage=True,
        selected_bean=None, bean_proposal=None, bean_selection_revision=0,
        coach=Coach(Recipe()), choose_bean=choose_bean,
        log_voice_session=lambda *_a, **_kw: None,
        log=lambda *_a, **_kw: None,
    )

    async def run_ordinal():
        await rtc_omni.committed(live, {
            'type': 'input_audio_transcription.committed',
            'item_id': 'u-ordinal-1',
            'source_identity': {'epoch': 2, 'configuration_revision': 2, 'input_revision': 10},
            'record': {'current': {'text': '嗯，第一款吧。', 'rejected': False}},
        }, connection=marker)
        assert chosen == ['ethiopia_bensa_washed_74158']
        assert live.choosing_bean is False

    asyncio.run(run_ordinal())
    assert rtc_omni.premature_selection('好嘞，帮你选上水洗埃塞俄比亚。') is True

    # 2. Multi-utterance IdleCheckin waits for the last utterance before cancelling
    now = [500.0]
    sent = []

    async def send(event):
        sent.append(event)

    live_ci = SimpleNamespace(
        id='cup-multi-ci', epoch=1, active=True, choosing_bean=True, omni_stage=True,
        omni_video=True, selected_bean=None, bean_proposal='ethiopia_bensa_washed_74158',
        coach=Coach(Recipe()), _omni_user_sequence=1, omni_workflow_paused=False,
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
        log=lambda *_a, **_kw: None,
    )
    checkin = rtc_omni.IdleCheckin(live_ci, marker, send, brew=None, clock=lambda: now[0])

    async def run_multi_ci():
        await checkin.observe({'type': 'session.ready'})
        await checkin.tick(ready=True, greeting_clear=True)
        now[0] = 505.5
        await checkin.tick(ready=True, greeting_clear=True)
        req_id = sent[-1]['request_id']
        await checkin.observe({
            'type': 'workflow.result', 'request_id': req_id,
            'result': {'run_id': 'wf-multi', 'workflow_id': rtc_omni.IDLE_CHECKIN_WORKFLOW_ID, 'state': 'running'},
        })
        await checkin.observe({
            'type': 'workflow.guidance', 'run_id': 'wf-multi',
            'status': 'published', 'response_id': 'workflow-multi-r',
        })
        await checkin.observe({
            'type': 'response.utterance', 'response_id': 'workflow-multi-r',
            'utterance_id': 'workflow-multi-r-0', 'text': '就选水洗埃塞俄比亚吗？',
        })
        await checkin.observe({
            'type': 'response.utterance', 'response_id': 'workflow-multi-r',
            'utterance_id': 'workflow-multi-r-1', 'text': '想喝的话跟我说一声。',
        })
        await checkin.observe({
            'type': 'playback.completed', 'response_id': 'workflow-multi-r',
            'utterance_id': 'workflow-multi-r-0',
        })
        assert checkin.state == 'running', 'must not cut off second utterance when first finishes'
        await checkin.observe({
            'type': 'playback.completed', 'response_id': 'workflow-multi-r',
            'utterance_id': 'workflow-multi-r-1',
        })
        assert checkin.state == 'cancelling'

    asyncio.run(run_multi_ci())


def test_fallback_returns_workflow_next_action_and_homophones_normalize():
    from coffee_helper.domain import Coach, Phase, Recipe

    # 1. ASR bean & ordinal homophones auto-correct cleanly
    assert rtc_omni.bean_ids_in('水洗爱塞俄比亚') == ['ethiopia_bensa_washed_74158']
    assert rtc_omni.bean_ids_in('日晒爱塞') == ['ethiopia_bensa_natural_74158']
    assert rtc_omni.bean_ids_in('密处理巴西') == ['brazil_daterra_honey_yellow_catuai']
    assert rtc_omni.bean_ids_in('秘处理巴西') == ['brazil_daterra_honey_yellow_catuai']
    assert rtc_omni.bean_ids_in('第一碗吧') == ['ethiopia_bensa_washed_74158']

    # 2. stage_reply_fallback never outputs legacy "我听到了" and directly returns workflow next step
    coach = Coach(Recipe())
    live = SimpleNamespace(
        id='cup-fb', epoch=1, active=True, choosing_bean=True, omni_stage=True,
        omni_video=True, selected_bean=None, bean_proposal=None,
        coach=coach, omni_workflow_paused=False,
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
    )
    choose_fb = rtc_omni.stage_reply_fallback(live, '随便聊聊')
    assert '我听到了' not in choose_fb and '水洗埃塞俄比亚' in choose_fb

    live.choosing_bean = False
    live.selected_bean = {'id': 'ethiopia_bensa_washed_74158', 'name': '水洗埃塞俄比亚'}
    for phase, expected in [
        (Phase.ACQUIRE, '放好分享壶，然后架上滤杯'),
        (Phase.PAPER, '滤纸'),
        (Phase.RINSE, '润湿'),
        (Phase.DISCARD, '润纸水'),
        (Phase.GROUNDS, '15克咖啡粉'),
    ]:
        coach.phase = phase
        fb = rtc_omni.stage_reply_fallback(live, '没听清的句子')
        assert '我听到了' not in fb and '没能播出来' not in fb
        assert expected in fb

    # 3. Rinse reminder mentioning future discard ("冲完记得把润纸水倒掉") is not blocked
    coach.phase = Phase.RINSE
    assert rtc_omni._native_step_mismatch(live, '现在先把滤纸冲湿贴好，冲完记得把润纸水倒掉。') is False

    # 4. response.silence does not reset 5s idle check-in timer, and schedule_workflow_reminder fires promptly
    now = [600.0]
    sent = []

    async def send(event):
        sent.append(event)

    checkin = rtc_omni.IdleCheckin(live, object(), send, brew=None, clock=lambda: now[0])

    async def run_timer():
        await checkin.observe({'type': 'session.ready'})
        await checkin.tick(ready=True, greeting_clear=True)
        now[0] = 602.0
        await checkin.observe({'type': 'response.silence'})
        assert checkin.last_activity_at == 600.0, 'response.silence must not reset activity timer'
        now[0] = 603.1
        await checkin.tick(ready=True, greeting_clear=True)
        assert sent and sent[-1]['workflow_id'] == rtc_omni.IDLE_CHECKIN_WORKFLOW_ID
        # Complete first check-in and verify continuous 3s repeat check-ins keep guiding via backend workflow
        req1 = sent[-1]['request_id']
        await checkin.observe({'type': 'workflow.result', 'request_id': req1,
                               'result': {'run_id': 'wf-cont-1', 'state': 'running'}})
        await checkin.observe({'type': 'workflow.guidance', 'run_id': 'wf-cont-1',
                               'status': 'published', 'response_id': 'workflow-cont-1'})
        now[0] = 607.0
        await checkin.observe({'type': 'workflow.guidance', 'run_id': 'wf-cont-1', 'status': 'delivered'})
        cancel1 = sent[-1]['request_id']
        await checkin.observe({'type': 'workflow.result', 'request_id': cancel1, 'result': {'status': 'cancelled'}})
        now[0] = 610.1
        await checkin.tick(ready=True, greeting_clear=True)
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == rtc_omni.IDLE_CHECKIN_REPEAT_WORKFLOW_ID
        assert checkin.phase_attempts == 2

        # Unverified background noise / empty response.done must NOT reset the 3s timer or phase_attempts!
        req2_pre = sent[-1]['request_id']
        await checkin.observe({'type': 'workflow.result', 'request_id': req2_pre,
                               'result': {'run_id': 'wf-cont-2', 'state': 'running'}})
        now[0] = 612.0
        await checkin.observe({'type': 'workflow.guidance', 'run_id': 'wf-cont-2', 'status': 'delivered'})
        cancel2_pre = sent[-1]['request_id']
        await checkin.observe({'type': 'workflow.result', 'request_id': cancel2_pre, 'result': {'status': 'cancelled'}})
        now[0] = 614.0
        await checkin.observe({'type': 'response.done', 'response_id': 'empty-silent-resp'})
        await checkin.observe({'type': 'chat.state', 'output': 'idle'})
        await checkin.observe({'type': 'input_audio_transcription.finalized',
                               'recipient_verified': False, 'rejected': False, 'text': '这个盒子我给了三个。'})
        assert checkin.last_activity_at == 612.0
        assert checkin.phase_attempts == 2
        now[0] = 615.1
        await checkin.tick(ready=True, greeting_clear=True)
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == rtc_omni.IDLE_CHECKIN_WORKFLOW_ID
        assert checkin.phase_attempts == 3

        # Also verify _omni_pending_workflow_reminder immediately triggers backend workflow without browser TTS
        req2 = sent[-1]['request_id']
        await checkin.observe({'type': 'workflow.result', 'request_id': req2,
                               'result': {'run_id': 'wf-cont-3', 'state': 'running'}})
        await checkin.observe({'type': 'workflow.guidance', 'run_id': 'wf-cont-3', 'status': 'delivered'})
        cancel2 = sent[-1]['request_id']
        await checkin.observe({'type': 'workflow.result', 'request_id': cancel2, 'result': {'status': 'cancelled'}})
        live._omni_pending_workflow_reminder = (live.epoch, coach.phase.value, '把15克咖啡粉倒进滤杯并拍平。')
        now[0] = 616.0
        await checkin.tick(ready=True, greeting_clear=True)
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == rtc_omni.IDLE_CHECKIN_WORKFLOW_ID
        assert live._omni_checkin_override == '把15克咖啡粉倒进滤杯并拍平。'

    asyncio.run(run_timer())

    # 5. Direct 30235 gateway: workflow.pause error on observation_provider_error dead run still starts 3s check-in,
    #    and response.tool.call without response_id (with incremented input_revision) gets checkin reply_instruction.
    sent_30235 = []

    async def send_30235(event):
        sent_30235.append(event)

    from coffee_helper import omni_brew_workflow
    coach.phase = Phase.GROUNDS
    live._omni_pending_workflow_reminder = None
    live.apply_omni_visual_state = lambda _p: asyncio.sleep(0)
    live.log = lambda *_a, **_kw: None
    brew_30235 = omni_brew_workflow.BrewWorkflow(live, send_30235, clock=lambda: now[0], single_node=True)
    checkin_30235 = rtc_omni.IdleCheckin(live, object(), send_30235, brew=brew_30235, clock=lambda: now[0])

    async def run_30235_fix():
        now[0] = 700.0
        await brew_30235.observe({'type': 'session.ready'})
        await checkin_30235.observe({'type': 'session.ready'})
        await brew_30235.tick(greeting_done=True, camera_t=1.0)
        await brew_30235.observe({
            'type': 'workflow.result', 'request_id': sent_30235[-1]['request_id'],
            'result': {'workflow_id': 'coffee-live-guide-grounds', 'run_id': 'wf-dead-obs', 'state': 'running'},
        })
        await checkin_30235.tick(ready=True, greeting_clear=True)
        now[0] = 703.1
        await checkin_30235.tick(ready=True, greeting_clear=True)
        pause_req = sent_30235[-1]['request_id']
        assert sent_30235[-1]['type'] == 'workflow.pause'
        # Upstream returns error because wf-dead-obs already ended via observation_provider_error
        err_ev = {'type': 'error', 'epoch': 1, 'request_id': pause_req, 'message': 'Run is not active'}
        await brew_30235.observe(err_ev)
        await checkin_30235.observe(err_ev)
        assert sent_30235[-1]['type'] == 'workflow.start'
        assert sent_30235[-1]['workflow_id'] == rtc_omni.IDLE_CHECKIN_WORKFLOW_ID
        assert live._omni_checkin_running is True

        gate = rtc_omni.GuidanceGate()
        conn_obj = object()
        # Simulate prior user turn having set terminal on (1, 1, 8)
        gate.terminal[((1, 1, 8), id(conn_obj))] = {'terminal': True, 'reason': 'prior'}
        gate.allow(live, {'type': 'response.created', 'epoch': 1, 'configuration_revision': 1,
                          'input_revision': 7, 'response_id': 'workflow-30235-ci'})
        # 30235 sends response.tool.call without response_id and bumped input_revision=8
        res = await gate.dispatch_tool(live, {
            'type': 'response.tool.call', 'epoch': 1, 'configuration_revision': 1,
            'input_revision': 8, 'call_id': 'tc-1', 'name': 'coffee_state', 'arguments': {},
        }, connection=conn_obj)
        assert 'checkin_prompt' in res
        assert '严禁保持沉默' in res.get('reply_instruction', '')

    asyncio.run(run_30235_fix())


def test_interactive_paper_rinse_discard_until_visual_grounds_starts_three_pours():
    from coffee_helper import omni_brew_workflow
    from coffee_helper.domain import Coach, Phase, Recipe

    # 1. On stage_live=True, paper/rinse/discard/grounds all use multi-frame debounced visual confirmation
    #    at 2Hz (interval_ms=500) without grounds_present cascade-skipping on paper/rinse/discard.
    defs = {
        d['id']: d
        for d in omni_brew_workflow.single_node_workflow_definitions(recipe=Recipe(), interactive_prep=True)
    }
    assert defs['coffee-live-guide-paper']['confirm_ms'] == 2000
    assert set(defs['coffee-live-guide-paper']['observations']) == {'paper_seated'}
    assert defs['coffee-live-guide-rinse']['confirm_ms'] == 1500
    assert 'grounds_present' not in defs['coffee-live-guide-rinse']['observations']
    assert defs['coffee-live-guide-discard']['confirm_ms'] == 1500
    assert 'grounds_present' not in defs['coffee-live-guide-discard']['observations']
    assert defs['coffee-live-guide-grounds']['confirm_ms'] == 2000

    # 2. Conversational replies ("好了" / "下一步" / multi-step catchup) advance paper -> rinse -> discard -> grounds
    coach = Coach(Recipe())
    coach.phase = Phase.PAPER
    published = []
    sent = []

    async def publish():
        published.append(coach.phase.value)

    async def send(ev):
        sent.append(ev)

    live = SimpleNamespace(
        id='cup-inter', epoch=1, active=True, choosing_bean=False,
        omni_stage=True, stage_live=True, omni_video=True,
        selected_bean={'id': 'ethiopia_bensa_washed_74158', 'name': '水洗埃塞俄比亚'},
        coach=coach, resume_needs_confirmation=False, omni_workflow_paused=False,
        omni_preparation_override=None, omni_visual=None,
        publish=publish, log=lambda *_a, **_kw: None, log_voice_session=lambda *_a, **_kw: None,
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
    )
    updates = []

    async def apply_visual(proj):
        updates.append(proj)
        if proj['phase'] == 'first_pour':
            coach.phase = Phase.FIRST
            coach.powder_added = True

    live.apply_omni_visual_state = apply_visual

    async def run_flow():
        # Casual "好了。" / "下一步" in paper/rinse/discard parses cleanly for gate_rescue & tool confirmation
        assert rtc_omni.controlled_completion('好了。', 'paper') == ('paper_placed', None)
        assert rtc_omni.controlled_completion('下一步。', 'rinse') == ('paper_rinsed', None)
        assert rtc_omni.controlled_completion('可以了。', 'discard_rinse') == ('rinse_discarded', None)
        assert rtc_omni.controlled_completion('倒掉了。', 'discard_rinse') == ('rinse_prepared', None)

        src1 = {'epoch': 1, 'configuration_revision': 1, 'input_revision': 1}
        await rtc_omni.committed(live, {
            'type': 'input_audio_transcription.committed', 'item_id': 'u1',
            'source_identity': src1,
            'record': {'current': {'text': '好了。', 'rejected': False}},
        })
        res1 = await rtc_omni.confirm_from_tool(live, {
            'source_identity': src1, 'arguments': {'action': 'paper_placed'},
        })
        assert res1['accepted'] is True
        assert coach.phase == Phase.RINSE
        assert 'paper_checked' not in coach.pending_actions

        # Multi-step tool confirmation (rinse_discarded directly from paper/rinse) jumps straight to grounds!
        coach.phase = Phase.PAPER
        src2 = {'epoch': 1, 'configuration_revision': 1, 'input_revision': 2}
        await rtc_omni.committed(live, {
            'type': 'input_audio_transcription.committed', 'item_id': 'u2',
            'source_identity': src2,
            'record': {'current': {'text': '滤纸冲好了，润纸水我也倒掉了。', 'rejected': False}},
        })
        res2 = await rtc_omni.confirm_from_tool(live, {
            'source_identity': src2, 'arguments': {'action': 'rinse_discarded'},
        })
        assert res2['accepted'] is True
        assert coach.phase == Phase.GROUNDS

        # Also test visual grounds_present catch-up straight from paper -> first_pour (three pours)!
        coach.phase = Phase.PAPER
        live.omni_preparation_override = None
        flow = omni_brew_workflow.BrewWorkflow(live, send, single_node=True)
        await flow.observe({'type': 'session.ready'})
        await flow.tick(greeting_done=True)
        assert sent[-1]['workflow_id'] == 'coffee-live-guide-paper'
        await flow.observe({
            'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
            'result': {'workflow_id': 'coffee-live-guide-paper', 'run_id': 'wf-p-inter', 'state': 'running'},
        })
        await flow.observe({
            'type': 'workflow.observation', 'seq': 1,
            'workflow_id': 'coffee-live-guide-paper', 'run_id': 'wf-p-inter',
            'source': {'frame_capture_us': [15_000_000]},
            'facts': {'grounds_present': 'yes'}, 'confidence': {'grounds_present': 0.91},
        })
        assert updates[-1]['phase'] == 'first_pour'
        assert updates[-1]['observed_steps'] == {
            'paper': 'observed', 'rinse': 'observed', 'rinse_discarded': 'observed', 'grounds': 'observed',
        }
        assert sent[-1]['type'] == 'workflow.cancel'
        assert sent[-1]['run_id'] == 'wf-p-inter'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'status': 'cancelled'}})
        await flow.tick(greeting_done=True)
        assert sent[-1]['workflow_id'] == 'coffee-live-guide-start_pour_1'

    asyncio.run(run_flow())


def test_uncommitted_bloom_question_recovers_and_stale_input_speaking_unlocks_brew_done():
    from coffee_helper.domain import Coach, Phase, Recipe

    now = [150.0]
    sent = []
    logs = []

    async def send(event):
        sent.append(event)

    coach = Coach(Recipe())
    coach.phase = Phase.WAIT
    coach.pour_count = 1
    marker = object()
    live = SimpleNamespace(
        id='cup-sync', epoch=3, active=True, choosing_bean=False, omni_stage=True,
        stage_live=True, omni_video=True,
        selected_bean={'id': 'ethiopia_bensa_washed_74158', 'name': '水洗埃塞俄比亚'},
        coach=coach, _omni_user_sequence=1, omni_workflow_paused=False,
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
        log=lambda name, payload: logs.append((name, payload)),
    )
    checkin = rtc_omni.IdleCheckin(live, marker, send, brew=None, clock=lambda: now[0])
    gate = rtc_omni.GuidanceGate()

    async def run():
        await checkin.observe({'type': 'session.ready'})
        await checkin.tick(ready=True, greeting_clear=True)
        # User asks softly during bloom; upstream emits input='speaking' + updated provisional text, then hangs
        now[0] = 158.0
        await checkin.observe({'type': 'chat.state', 'input': 'speaking'})
        await checkin.observe({
            'type': 'input_audio_transcription.updated',
            'epoch': 3,
            'provisional_text': '为什么要闷蒸呢？',
        })
        assert live._omni_pending_user_question['text'] == '为什么要闷蒸呢？'
        # After 5.0s with no new ASR packets, stuck input_speaking automatically unlocks and triggers unanswered question reply!
        now[0] = 163.2
        await checkin.tick(ready=True, greeting_clear=True)
        assert checkin.input_speaking is False
        assert len(sent) == 1
        assert sent[0]['workflow_id'] == rtc_omni.IDLE_CHECKIN_WORKFLOW_ID
        assert any(row[1].get('type') == 'coffee.unanswered_question.triggered' for row in logs)

        # When coffee_state is called for that workflow turn, it surfaces pending_user_question & reply_instruction
        gate.allow(live, {'type': 'response.created', 'epoch': 3, 'response_id': 'workflow-ans-1'})
        tool_res = await gate.dispatch_tool(
            live,
            {'type': 'response.tool.call', 'epoch': 3, 'response_id': 'workflow-ans-1', 'name': 'coffee_state', 'arguments': {}},
            connection=marker,
        )
        assert tool_res['pending_user_question'] == '为什么要闷蒸呢？'
        assert '为什么要闷蒸呢？' in tool_res['reply_instruction']

        # Retire that checkin
        await checkin.observe({
            'type': 'workflow.result', 'request_id': sent[0]['request_id'],
            'result': {'run_id': 'wf-q1', 'workflow_id': rtc_omni.IDLE_CHECKIN_WORKFLOW_ID, 'state': 'running'},
        })
        await checkin.observe({'type': 'workflow.guidance', 'run_id': 'wf-q1', 'status': 'delivered', 'response_id': 'workflow-ans-1'})
        await checkin.observe({
            'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
            'result': {'run_id': 'wf-q1', 'status': 'cancelled'},
        })

        # Also verify GuidanceGate blocks a stale previous-step guess during first_pour when model skips coffee_state
        coach.phase = Phase.FIRST
        coach.observed_steps['grounds'] = 'observed'
        live._omni_checkin_running = True
        live._omni_checkin_responses = {'workflow-stale-1'}
        gate.allow(live, {'type': 'response.created', 'epoch': 3, 'response_id': 'workflow-stale-1'})
        allowed = gate.allow(live, {
            'type': 'response.utterance', 'epoch': 3,
            'response_id': 'workflow-stale-1', 'utterance_id': 'workflow-stale-1-0',
            'text': '咖啡粉加好了吗？加好就可以开始第一段注水了。',
        })
        assert allowed is False
        assert live._omni_pending_workflow_reminder is not None
        assert '第一段注水' in live._omni_pending_workflow_reminder[2]
        live._omni_checkin_running = False
        live._omni_pending_workflow_reminder = None

        # Finally, even if input='speaking' got stuck again right before phase=DONE, done announcement still unlocks and fires!
        now[0] = 200.0
        await checkin.observe({'type': 'chat.state', 'input': 'speaking'})
        coach.phase = Phase.DONE
        now[0] = 205.5
        await checkin.tick(ready=True, greeting_clear=True)
        now[0] = 206.5
        await checkin.tick(ready=True, greeting_clear=True)
        assert any(row[1].get('type') == 'coffee.brew_done.announced' for row in logs)

    asyncio.run(run())


def test_trailing_asr_and_decoder_boundary_neither_double_trigger_nor_cut_off_answer():
    from coffee_helper.domain import Coach, Recipe

    now = [6.0]
    sent = []
    logs = []

    async def send(event):
        sent.append(event)

    live = SimpleNamespace(
        id='cup-ddeb', epoch=3, active=True, choosing_bean=True, omni_stage=True,
        stage_live=True, omni_video=True, selected_bean=None, bean_proposal=None,
        coach=Coach(Recipe()), _omni_user_sequence=1, omni_workflow_paused=False,
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
        log=lambda name, payload: logs.append((name, payload)),
    )
    checkin = rtc_omni.IdleCheckin(live, object(), send, brew=None, clock=lambda: now[0])

    async def run():
        await checkin.observe({'type': 'session.ready'})
        await checkin.tick(ready=True, greeting_clear=True)

        # 1. User asks "今天有什么咖啡啊？" and it commits; 72ms later a trailing updated("你今天有什么咖啡啊？") arrives
        now[0] = 7.9
        await checkin.observe({
            'type': 'input_audio_transcription.committed',
            'record': {'current': {'text': '今天有什么咖啡啊？', 'rejected': False}},
        })
        now[0] = 8.25
        await checkin.observe({'type': 'response.utterance', 'response_id': 'r1', 'utterance_id': 'r1-0'})
        now[0] = 8.33
        await checkin.observe({'type': 'input_audio_transcription.updated', 'provisional_text': '你今天有什么咖啡啊？'})
        assert live._omni_pending_user_question is None
        now[0] = 8.58
        await checkin.observe({'type': 'playback.started', 'response_id': 'r1', 'utterance_id': 'r1-0'})
        now[0] = 16.92
        await checkin.observe({'type': 'playback.completed', 'response_id': 'r1', 'utterance_id': 'r1-0'})
        # 0.12s after playback ends -> must NOT prematurely fire unanswered_question!
        now[0] = 17.04
        await checkin.tick(ready=True, greeting_clear=True)
        assert sent == []

        # 2. User asks "这几款有什么区别？这几款有什么区别？" without commit -> answered once, not cut off by decoder_boundary
        now[0] = 23.77
        await checkin.observe({
            'type': 'input_audio_transcription.updated',
            'provisional_text': '这几款有什么区别？这几款有什么区别？',
        })
        now[0] = 26.2
        await checkin.tick(ready=True, greeting_clear=True)
        assert len(sent) == 1
        assert sent[0]['workflow_id'] == rtc_omni.IDLE_CHECKIN_WORKFLOW_ID
        await checkin.observe({
            'type': 'workflow.result', 'request_id': sent[0]['request_id'],
            'result': {'run_id': 'wf-diff', 'workflow_id': rtc_omni.IDLE_CHECKIN_WORKFLOW_ID, 'state': 'running'},
        })
        await checkin.observe({
            'type': 'workflow.guidance', 'run_id': 'wf-diff',
            'response_id': 'workflow-diff-1', 'status': 'published',
        })
        now[0] = 28.3
        await checkin.observe({
            'type': 'playback.started', 'response_id': 'workflow-diff-1', 'utterance_id': 'workflow-diff-1-0',
        })
        # Late 5.25s decoder_boundary + unverified input='speaking' arrives mid-answer: must NOT cancel or re-queue!
        now[0] = 29.02
        await checkin.observe({
            'type': 'input_audio_transcription.finalized',
            'reason': 'decoder_boundary', 'recipient_verified': False, 'rejected': False,
            'text': '这几款有什么区别？这几款有什么区别？',
        })
        await checkin.observe({'type': 'chat.state', 'input': 'speaking'})
        assert checkin.state == 'running'
        assert not any(m.get('type') == 'workflow.cancel' for m in sent)
        assert live._omni_pending_user_question['triggered'] is True

        # Answer finishes cleanly, and does NOT re-trigger unanswered_question for the same text
        now[0] = 32.0
        await checkin.observe({'type': 'chat.state', 'input': 'idle'})
        await checkin.observe({
            'type': 'playback.completed', 'response_id': 'workflow-diff-1', 'utterance_id': 'workflow-diff-1-0',
        })
        await checkin.observe({
            'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
            'result': {'run_id': 'wf-diff', 'status': 'cancelled'},
        })
        triggered_count = sum(1 for _, p in logs if p.get('type') == 'coffee.unanswered_question.triggered')
        now[0] = 34.5
        await checkin.tick(ready=True, greeting_clear=True)
        assert sum(1 for _, p in logs if p.get('type') == 'coffee.unanswered_question.triggered') == triggered_count

    asyncio.run(run())


def test_stage_streamlined_flow_no_pouring_pause_no_double_prep_speech_and_fuzzy_bean_rescue():
    from coffee_helper import omni_brew_workflow
    from coffee_helper.domain import Coach, Phase, Recipe

    # 1. Interactive prep disables respond_immediately on rinse/discard/grounds to eliminate double broadcasts
    defs = {
        item['id']: item
        for item in omni_brew_workflow.single_node_workflow_definitions(rounds=3, interactive_prep=True)
    }
    assert defs['coffee-live-guide-paper']['flow']['nodes']['paper']['respond_immediately'] is True
    for silent_node in ('rinse', 'discard', 'grounds', 'pour_1', 'pour_2', 'pour_3'):
        assert defs[f'coffee-live-guide-{silent_node}']['flow']['nodes'][silent_node]['respond_immediately'] is False
    for spoken_node in ('start_pour_1', 'start_pour_2', 'start_pour_3', 'finish'):
        assert defs[f'coffee-live-guide-{spoken_node}']['flow']['nodes'][spoken_node]['respond_immediately'] is True

    # 2. Homophone normalization rescues real-world mishearings ("地处与巴西", "必处理巴西", "在伦比啊", "塞内加尔")
    assert rtc_omni.bean_ids_in('地处与巴西') == ['brazil_daterra_honey_yellow_catuai']
    assert rtc_omni.bean_ids_in('必处理巴西') == ['brazil_daterra_honey_yellow_catuai']
    assert len(rtc_omni.bean_ids_in('在伦比啊')) == 2
    assert rtc_omni.bean_ids_in('水洗哥伦比亚') == ['ethiopia_bensa_washed_74158']

    now = [10.0]
    sent = []
    logs = []
    chosen = []

    async def send(event):
        sent.append(event)

    coach = Coach(Recipe())
    marker = object()

    async def choose_bean(bean_id, *, epoch, turn, version=0):
        chosen.append(bean_id)
        live.choosing_bean = False
        live.selected_bean = {'id': bean_id, 'name': '蜜处理巴西'}
        coach.phase = Phase.DRIPPER
        return True

    live = SimpleNamespace(
        id='cup-smooth', epoch=3, active=True, choosing_bean=True, omni_stage=True,
        stage_live=True, omni_video=True, selected_bean=None, bean_proposal=None,
        choose_bean=choose_bean, coach=coach, _omni_user_sequence=1, omni_workflow_paused=False,
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
        log=lambda name, payload: logs.append((name, payload)),
    )
    checkin = rtc_omni.IdleCheckin(live, marker, send, brew=None, clock=lambda: now[0])
    gate = rtc_omni.GuidanceGate()

    async def run():
        await checkin.observe({'type': 'session.ready'})
        await checkin.tick(ready=True, greeting_clear=True)

        # Streaming partial prefixes without a bean name (hitting bean_dialogue.interpret 3-tuple)
        # must NEVER raise ValueError or leave stale pending choices if followed by a question!
        now[0] = 20.5
        for partial in ('一。', '我想', '我想喝', '水洗'):
            await checkin.observe({
                'type': 'input_audio_transcription.updated',
                'provisional_text': partial, 'rejected': False,
            })
        assert getattr(live, '_omni_pending_uncommitted_bean', None) is None
        await checkin.observe({
            'type': 'input_audio_transcription.updated',
            'provisional_text': '水洗埃塞', 'rejected': False,
        })
        assert live._omni_pending_uncommitted_bean['ids'] == ['ethiopia_bensa_washed_74158']
        await checkin.observe({
            'type': 'input_audio_transcription.updated',
            'provisional_text': '水洗埃塞和日晒埃塞有什么区别？', 'rejected': False,
        })
        assert live._omni_pending_uncommitted_bean is None
        live._omni_pending_user_question = None

        # Uncommitted finalized("地处与巴西") with recipient_verified=False rescues bean selection after 1.4s!
        now[0] = 22.4
        await checkin.observe({
            'type': 'input_audio_transcription.finalized',
            'reason': 'local_agreement', 'recipient_verified': False, 'rejected': False,
            'text': '地处与巴西',
        })
        now[0] = 24.0
        await checkin.tick(ready=True, greeting_clear=True)
        assert chosen == ['brazil_daterra_honey_yellow_catuai']
        assert live.choosing_bean is False
        assert any(p.get('type') == 'coffee.bean.provisional_rescued' for _, p in logs)
        assert len(sent) == 1 and sent[0]['workflow_id'] == rtc_omni.IDLE_CHECKIN_WORKFLOW_ID

        # Retire the bean rescue reminder
        await checkin.retire('done')
        sent.clear()

        # 3. During POURING, IdleCheckin NEVER triggers or pauses vision even after 25s of silence!
        coach.phase = Phase.POURING
        coach.pour_count = 2
        now[0] = 100.0
        await checkin.tick(ready=True, greeting_clear=True)
        for t_val in (104.0, 108.0, 115.0, 125.0):
            now[0] = t_val
            await checkin.tick(ready=True, greeting_clear=True)
        assert sent == []

        # 4. Knowledge question ("不放滤纸会怎么样？") and sequential preview ("现在把润纸水倒掉，然后我们加咖啡粉。") are NOT blocked!
        coach.phase = Phase.PAPER
        src1 = {'epoch': 3, 'configuration_revision': 1, 'input_revision': 10}
        ev_commit = {
            'type': 'input_audio_transcription.committed', 'item_id': 'q-paper',
            'source_identity': src1,
            'record': {'current': {'text': '不放滤纸会怎么样？', 'rejected': False}},
        }
        live._omni_latest_input = {'key': rtc_omni.source_key(ev_commit), 'epoch': 3, 'text': '不放滤纸会怎么样？', 'connection': marker}
        gate.note_input(live, ev_commit)
        gate.allow(live, {'type': 'response.created', 'epoch': 3, 'response_id': 'r-why', 'source_identity': src1})
        assert gate.allow(live, {
            'type': 'response.utterance', 'epoch': 3, 'response_id': 'r-why', 'utterance_id': 'r-why-0',
            'source_identity': src1, 'text': '所以滤纸还是得放，放好了跟我说。',
        }) is True

        coach.phase = Phase.DISCARD
        assert rtc_omni._native_step_mismatch(live, '现在把润纸水倒掉，然后我们加咖啡粉。') is False

    asyncio.run(run())


def test_incremental_local_agreement_asr_stitches_and_triggers_unanswered_question():
    from coffee_helper.domain import Coach, Phase, Recipe

    now = [49.0]
    sent = []
    logs = []
    marker = object()

    async def send(event):
        sent.append(event)

    coach = Coach(Recipe())
    coach.phase = Phase.PAPER
    coach.observed_steps['dripper'] = 'observed'
    live = SimpleNamespace(
        id='cup-stitch', epoch=3, active=True, choosing_bean=False, omni_stage=True,
        stage_live=True, omni_video=True,
        selected_bean={'id': 'brazil_daterra_honey_yellow_catuai', 'name': '蜜处理巴西'},
        bean_proposal=None, coach=coach, _omni_user_sequence=1, omni_workflow_paused=False,
        rtc_observation=SimpleNamespace(read=lambda _l: {}),
        log=lambda name, payload: logs.append((name, payload)),
    )
    checkin = rtc_omni.IdleCheckin(live, marker, send, brew=None, clock=lambda: now[0])
    gate = rtc_omni.GuidanceGate()

    async def run():
        await checkin.observe({'type': 'session.ready'})
        await checkin.tick(ready=True, greeting_clear=True)

        # Replay exact 20126 local_agreement incremental chunks for "一定要放滤纸吗？"
        now[0] = 49.53
        await checkin.observe({'type': 'input_audio_transcription.updated', 'epoch': 3, 'provisional_text': '一定要。'})
        now[0] = 49.89
        await checkin.observe({
            'type': 'input_audio_transcription.finalized', 'epoch': 3, 'item_id': 'seg-1',
            'reason': 'local_agreement', 'recipient_verified': False, 'rejected': False,
            'record': {'current': {'text': '一定要', 'rejected': False}},
        })
        await checkin.observe({'type': 'input_audio_transcription.updated', 'epoch': 3, 'provisional_text': '放滤纸。'})
        now[0] = 50.26
        await checkin.observe({
            'type': 'input_audio_transcription.finalized', 'epoch': 3, 'item_id': 'seg-2',
            'reason': 'local_agreement', 'recipient_verified': False, 'rejected': False,
            'record': {'current': {'text': '放滤纸', 'rejected': False}},
        })
        await checkin.observe({'type': 'input_audio_transcription.updated', 'epoch': 3, 'provisional_text': '吗？'})
        assert live._omni_pending_user_question['text'] == '一定要放滤纸吗？'

        now[0] = 50.54
        await checkin.observe({
            'type': 'input_audio_transcription.finalized', 'epoch': 3, 'item_id': 'seg-3',
            'reason': 'local_agreement', 'recipient_verified': False, 'rejected': False,
            'record': {'current': {'text': '吗', 'rejected': False}},
        })
        await checkin.observe({'type': 'input_audio_transcription.updated', 'epoch': 3, 'provisional_text': '？'})
        assert live._omni_pending_user_question['text'] == '一定要放滤纸吗？'

        # After 2.2s with no upstream commit/response, local unanswered_question rescue fires!
        now[0] = 52.8
        await checkin.tick(ready=True, greeting_clear=True)
        assert len(sent) == 1
        assert sent[0]['workflow_id'] == rtc_omni.IDLE_CHECKIN_WORKFLOW_ID
        triggered = [p for _, p in logs if p.get('type') == 'coffee.unanswered_question.triggered']
        assert len(triggered) == 1
        assert triggered[0]['question'] == '一定要放滤纸吗？'

        # coffee_state surfaces the full stitched question in reply_instruction
        gate.allow(live, {'type': 'response.created', 'epoch': 3, 'response_id': 'workflow-stitch-1'})
        tool_res = await gate.dispatch_tool(
            live,
            {'type': 'response.tool.call', 'epoch': 3, 'response_id': 'workflow-stitch-1', 'name': 'coffee_state', 'arguments': {}},
            connection=marker,
        )
        assert tool_res['pending_user_question'] == '一定要放滤纸吗？'
        assert '一定要放滤纸吗？' in tool_res['reply_instruction']

        # Cumulative updates do not duplicate text, and a >3.5s gap starts a fresh utterance
        assert rtc_omni._stitch_provisional_asr_text(live, '一定要', 60.0, finalized=True, item_id='c-1') == '一定要'
        assert rtc_omni._stitch_provisional_asr_text(live, '一定要放滤纸吗？', 60.3, finalized=False) == '一定要放滤纸吗？'
        assert rtc_omni._stitch_provisional_asr_text(live, '水温多少？', 65.0, finalized=False) == '水温多少？'

    asyncio.run(run())




