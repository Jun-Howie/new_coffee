import asyncio
import base64
import json
from types import SimpleNamespace

import pytest

from coffee_helper import rtc_omni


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


def test_assistant_persona_is_first_person_xiaoxiong():
    live = SimpleNamespace(choosing_bean=True, selected_bean=None, epoch=1, omni_video=False)
    config = rtc_omni.configuration(live)['session']
    assert config['assistant_name'] == '小熊'
    assert config['assistant_aliases'] == ['咖啡大师小熊', '咖啡师']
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
    assert rtc_omni.addressed_main_clause('咖啡大师小熊，我想喝云南这支。').startswith('我想喝云南')
    assert rtc_omni.addressed_main_clause('麦麦，我想喝云南这支。').startswith('我想喝云南')


@pytest.mark.parametrize('text', [
    '我想选择这个云南的梦莲卡蒂姆，买买。',
    '我想选择这个云南的孟连卡蒂姆，麦麦。',
    '咖啡大师小熊，我想选择这个云南的孟连卡蒂姆。',
    '我选择云南孟连卡蒂姆。',
])
def test_noisy_explicit_order_retains_two_catalog_anchors(text):
    command = rtc_omni.selection_command(text)
    assert rtc_omni.bean_dialogue.interpret(command)[0] == 'yunnan_catimor'


@pytest.mark.parametrize('text', [
    '我不想选择这个云南的梦莲卡蒂姆，买买。',
    '他说我想选择这个云南的梦莲卡蒂姆，买买。',
    '我想选择这个云南的梦莲卡蒂姆会不会苦？',
    '我想选择云南和哥伦比亚。',
    '如果我想选择云南的梦莲卡蒂姆呢？',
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
    for message in ({'type': 'session.update', 'session': {}},
                    {'type': 'tool.result', 'result': {}},
                    {'type': 'workflow.start', 'workflow_id': 'coffee-guide'}):
        with pytest.raises(ValueError):
            rtc_omni.client_message(json.dumps(message))


def test_state_is_explicitly_without_visual_evidence():
    live = SimpleNamespace(choosing_bean=False, selected_bean={'id': 'yunnan'}, epoch=3,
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
    event = {'item_id': 'a', 'record': {'current': {'text': '麦麦，我想喝云南这支。', 'rejected': False}}}
    async def run():
        await rtc_omni.committed(live, event)
        await rtc_omni.committed(live, event)
        await rtc_omni.committed(live, {'item_id': 'b', 'record': {'current': {'text': '不要云南', 'rejected': False}}})
        await rtc_omni.committed(live, {'item_id': 'c', 'record': {'current': {'text': '我选云南', 'rejected': True}}})
    asyncio.run(run())
    assert chosen == ['yunnan_catimor']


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
    gate.note_input(live, gate_event('input_audio_transcription.committed', '麦麦，我想喝云南这支。'))
    assert gate.allow(live, gate_event('response.utterance'))


@pytest.mark.parametrize('text', [
    '我喝这个云南的豆子可以吗？',
    '麦麦，我喝这个云南的豆子可以吗？',
    '我想喝这支云南咖啡豆，可以吗？',
    '小熊，我选云南行吗？',
    '我就要云南好吗？',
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
    assert chosen == ['yunnan_catimor']
    assert next(kw['transcript'] for args, kw in logs if args[0] == 'omni_user_commit') == text


@pytest.mark.parametrize('text', [
    '云南怎么样？',
    '这支云南可以吗？',
    '我不喝云南',
    '我喝云南会不会苦？',
    '我喝云南还是哥伦比亚可以吗？',
    '他说我喝云南可以吗？',
    '“我喝云南可以吗？”',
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


def play_offer(live, *, complete=True, text='还没提交豆款呢，确认一下，就选云南孟连卡蒂姆，对吧？'):
    rtc_omni.note_bean_output(live, {'type': 'response.utterance', 'text': text,
        'utterance_id': 'offer', 'response_id': 'proposal'})
    if complete:
        rtc_omni.note_bean_output(live, {'type': 'playback.completed', 'utterance_id': 'offer'})


@pytest.mark.parametrize('text', ['嗯，我选择云南。', '好的，我就选择云南。', '那我选择云南。', '麦麦，嗯，我选择云南。'])
def test_colloquial_explicit_selection_commits(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'explicit'))
    assert chosen == ['yunnan_catimor']


@pytest.mark.parametrize('reply', ['对。', '是的。', '好。', '好的', '就这支', '可以'])
def test_short_confirmation_consumes_completed_offer_once(reply):
    live, chosen = selection_live()
    async def run():
        await say_to_selection(live, '那我选好了吗？', 'question')
        play_offer(live)
        await say_to_selection(live, reply, 'yes')
        await say_to_selection(live, reply, 'yes')
    asyncio.run(run())
    assert chosen == ['yunnan_catimor']


@pytest.mark.parametrize('condition', ['missing', 'incomplete', 'interrupted', 'topic', 'negative', 'old_epoch', 'multiple'])
def test_unheard_old_or_ambiguous_offer_cannot_authorize_short_confirmation(condition):
    live, chosen = selection_live()
    live.bean_proposal = 'yunnan_catimor'
    async def run():
        await say_to_selection(live, '那我选好了吗？', 'question')
        if condition != 'missing':
            text = ('选云南还是哥伦比亚，确认吗？' if condition == 'multiple'
                    else '就选云南孟连卡蒂姆，对吧？')
            play_offer(live, complete=condition not in ('incomplete', 'interrupted'), text=text)
        if condition == 'interrupted':
            rtc_omni.note_bean_output(live, {'type': 'playback.clear', 'response_ids': ['proposal']})
        if condition == 'topic':
            await say_to_selection(live, '今天天气怎样？', 'weather')
        if condition == 'negative':
            await say_to_selection(live, '我不喝云南。', 'no')
        if condition == 'old_epoch':
            live.epoch += 1
        await say_to_selection(live, '对。', 'yes')
        await say_to_selection(live, '好。', 'again')
    asyncio.run(run())
    assert not chosen


def test_selection_status_question_keeps_candidate_but_requires_completed_new_offer():
    live, chosen = selection_live()
    live.bean_proposal = 'yunnan_catimor'
    async def run():
        await say_to_selection(live, '那我选好了吗？', 'status')
        assert live.bean_proposal == 'yunnan_catimor'
        play_offer(live)
        await say_to_selection(live, '对。', 'confirmed')
    asyncio.run(run())
    assert chosen == ['yunnan_catimor']


def test_negative_assistant_question_cannot_authorize_yes():
    live, chosen = selection_live()
    async def run():
        await say_to_selection(live, '云南怎么样？', 'question')
        play_offer(live, text='不要选云南孟连卡蒂姆，好吗？')
        await say_to_selection(live, '对。', 'agree')
    asyncio.run(run())
    assert not chosen


def test_old_response_identity_cannot_create_fresh_offer():
    live, chosen = selection_live()
    live._omni_latest_input_key = (1, 1, 9)
    rtc_omni.note_bean_output(live, {
        'type': 'response.utterance', 'text': '就选云南孟连卡蒂姆，对吧？',
        'utterance_id': 'old', 'response_id': 'old-response',
        'epoch': 1, 'configuration_revision': 1, 'input_revision': 8})
    rtc_omni.note_bean_output(live, {'type': 'playback.completed', 'utterance_id': 'old'})
    asyncio.run(say_to_selection(live, '对。', 'yes'))
    assert not chosen


@pytest.mark.parametrize('text', [
    '我确认了解云南豆的风味，你喝过吗？',
    '确认一下云南孟连卡蒂姆的味道，你喝过吗？',
    '云南孟连卡蒂姆有花香，确认对吗？',
    '就选云南孟连卡蒂姆，味道会酸吗？',
])
def test_bean_mention_and_unrelated_question_do_not_authorize_yes(text):
    live, chosen = selection_live()
    async def run():
        await say_to_selection(live, '云南怎么样？', 'question')
        play_offer(live, text=text)
        await say_to_selection(live, '对。', 'agree')
    asyncio.run(run())
    assert not chosen


@pytest.mark.parametrize('text', [
    '我想选择这个云南的梦莲卡蒂姆的豆子，可以吗？',
    '麦麦，我想选择这个云南的梦莲卡蒂姆的豆子，可以吗？',
    '嗯，我想选择这个云南的孟连卡蒂姆的豆子，行吗？',
    '我想喝这款云南的梦莲卡蒂姆的咖啡豆好吗？',
    '我就要云南孟连卡蒂姆的豆子。',
])
def test_combined_order_skeleton_keeps_regional_name_recovery(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'combination'))
    assert chosen == ['yunnan_catimor']


@pytest.mark.parametrize('condition', ['complete', 'candidate_missing', 'question_missing',
    'interrupted', 'different_response', 'different_identity', 'multiple', 'topic', 'negative'])
def test_split_confirmation_requires_both_units_from_same_response(condition):
    live, chosen = selection_live()
    async def run():
        await say_to_selection(live, '云南的风味怎么样？', 'q')
        first = {'type': 'response.utterance', 'utterance_id': 'named',
                 'response_id': 'same', 'text': '这款云南孟连卡蒂姆有白兰花风味。'}
        second = {'type': 'response.utterance', 'utterance_id': 'ask',
                  'response_id': 'same', 'text': '确认选这款吗？'}
        if condition == 'different_response':
            second['response_id'] = 'other'
        if condition == 'different_identity':
            second.update(epoch=1, configuration_revision=1, input_revision=3)
        if condition == 'multiple':
            first['text'] += '哥伦比亚也有果香。'
        rtc_omni.note_bean_output(live, first)
        rtc_omni.note_bean_output(live, second)
        if condition != 'candidate_missing':
            rtc_omni.note_bean_output(live, {'type': 'playback.completed', 'utterance_id': 'named'})
        if condition != 'question_missing':
            rtc_omni.note_bean_output(live, {'type': 'playback.completed', 'utterance_id': 'ask'})
        if condition == 'interrupted':
            rtc_omni.note_bean_output(live, {'type': 'playback.clear', 'response_ids': ['same']})
        if condition in ('topic', 'negative'):
            await say_to_selection(live, '今天天气如何？' if condition == 'topic' else '我不选云南。', 'divert')
        await say_to_selection(live, '确认。', 'yes')
        await say_to_selection(live, '确认。', 'yes')
    asyncio.run(run())
    assert chosen == (['yunnan_catimor'] if condition == 'complete' else [])


@pytest.mark.parametrize('text,blocked', [
    ('好的，已经帮你选定云南孟连卡蒂姆。', True),
    ('我已经提交这款云南豆了。', True),
    ('还没提交豆款呢，确认一下，就选云南孟连卡蒂姆，对吧？', False),
    ('我没有选定这支云南豆。', False),
    ('云南孟连卡蒂姆有白兰花风味。', False),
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
        await say_to_selection(live, '云南怎么样？', 'question')
        play_offer(live, complete=False)
        rtc_omni.note_bean_output(live, {'type': 'playback.completed',
            'utterance_id': 'offer', 'response_id': 'another-response'})
        await say_to_selection(live, '确定。', 'yes')
    asyncio.run(run())
    assert not chosen


@pytest.mark.parametrize('text', ['我选云南？', '嗯，我选择云南？', '我想喝云南?', '我选择这个云南的梦莲卡蒂姆的豆子？'])
def test_plain_question_mark_does_not_become_order(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'question'))
    assert not chosen


@pytest.mark.parametrize('text,blocked', [
    ('好嘞，云南孟连卡蒂姆，这就给你安排上。', True),
    ('好嘞，云南孟连卡蒂姆，确认了。', True),
    ('云南这款豆，这就给你安排上。', True),
    ('好嘞，云南孟连卡蒂姆，这就给你安排上，可以吗？', False),
    ('云南孟连卡蒂姆，确认了吗？', False),
    ('云南孟连卡蒂姆，还没给你安排上。', False),
    ('云南孟连卡蒂姆，没有确认了。', False),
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
    '我想喝云南这只豆子。',
    '麦麦，我想喝云南这只豆子。',
    '我想选择这只云南的梦莲卡蒂姆的豆子，可以吗？',
    '我想喝一只云南的豆子。',
    '我想喝这个云南这款咖啡豆。',
    '我想选择云南这支豆子，可以吗？',
    '我想选择云南这只豆子，可以吗？',
])
def test_catalog_classifier_normalization_combines_with_existing_orders(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'classifier'))
    assert chosen == ['yunnan_catimor']


@pytest.mark.parametrize('answer', ['确确认。', '确认。', '确确定。', '确定。'])
def test_single_utterance_named_candidate_and_classifier_question_accept_short_yes(answer):
    live, chosen = selection_live()
    async def run():
        source = {'epoch': 1, 'configuration_revision': 1, 'input_revision': 15}
        await rtc_omni.committed(live, {
            'type': 'input_audio_transcription.committed',
            'item_id': 'question', 'turn_id': 'question-turn',
            'source_identity': source,
            'record': {'current': {'text': '云南的风味怎么样？', 'rejected': False,
                                   'start_sample': 32000, 'end_sample': 64000}},
        })
        assert live._omni_latest_input_key == (1, 1, 15)
        rtc_omni.note_bean_output(live, {
            'type': 'response.utterance', **source,
            'response_id': 'confirmation-response', 'utterance_id': 'confirmation-unit',
            'text': '云南孟连卡蒂姆，厌氧水洗的，风味有白兰花、山胡椒、枫糖、木姜子和绿茶。确认选这只吗？',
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
    assert chosen == ['yunnan_catimor']


@pytest.mark.parametrize('text', [
    '我不喝云南这只豆子。',
    '我想喝云南这只豆子？',
    '这只云南的豆子可以吗？',
    '我想喝一只云南和哥伦比亚的豆子。',
    '如果我想喝云南这只豆子可以吗？',
    '他说我想喝云南这只豆子。',
    '确确认云南和哥伦比亚。',
])
def test_classifier_and_repeated_syllables_do_not_weaken_authorization(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'ambiguous'))
    assert not chosen


@pytest.mark.parametrize('text,blocked', [
    ('云南孟连卡蒂姆，已经确认啦。', True),
    ('云南孟连卡蒂姆，已经确认好了。', True),
    ('云南孟连卡蒂姆，已经确认了吗？', False),
    ('云南孟连卡蒂姆，还没有确认好。', False),
    ('云南孟连卡蒂姆，已经确认了它的产地。', False),
    ('会议时间已经确认啦。', False),
])
def test_named_confirmation_variants_block_only_premature_selection_claims(text, blocked):
    live = gate_live()
    live.choosing_bean = True
    gate = rtc_omni.GuidanceGate()
    assert gate.allow(live, {**gate_event('response.utterance'), 'text': text}) is not blocked


@pytest.mark.parametrize('prefix', ['对的，', '对，', '是的，', '嗯，', '好的，', '那，', '行，', '可以，', '麦麦，对的，'])
@pytest.mark.parametrize('verb', ['选择', '选', '想选择', '想喝'])
@pytest.mark.parametrize('bean_phrase', ['这个云南的豆子', '云南这个豆子', '这支云南的梦莲卡蒂姆的豆子'])
def test_affirmative_marker_order_combinations(prefix, verb, bean_phrase):
    live, chosen = selection_live()
    original = prefix + '我' + verb + bean_phrase + '。'
    asyncio.run(say_to_selection(live, original, 'combination'))
    assert chosen == ['yunnan_catimor']


@pytest.mark.parametrize('text', [
    '对的，我想选择云南这个豆子。',
    '我想喝云南这只豆子。',
    '我想选择这个云南的梦莲卡蒂姆的豆子，可以吗？',
    '嗯，我选择云南。',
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
    assert accepted == ['yunnan_catimor']
    assert next(fields['transcript'] for event, fields in captured if event == 'omni_user_commit') == text


@pytest.mark.parametrize('text', [
    '对的，我不想选择云南这个豆子。',
    '是的，如果我选择云南这个豆子，可以吗？',
    '好的，他说我想选择云南这个豆子。',
    '行，我想选择云南这个豆子？',
    '可以，我想喝云南这个豆子会不会苦？',
    '对的，我想选择云南和哥伦比亚。',
    '对的',
    '可以',
])
def test_affirmative_prefix_without_complete_order_needs_no_commit(text):
    live, chosen = selection_live()
    live.bean_proposal = 'yunnan_catimor'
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
                                    'record': {'current': {'text': '麦麦，我想选云南。', 'rejected': False}}})
        await greeting.observe({'type': 'workflow.result', 'request_id': greeting.request_id,
                                'result': {'run_id': 'owned'}})
        if not before_result:
            await greeting.observe({'type': 'input_audio_transcription.committed',
                                    'record': {'current': {'text': '麦麦，我想选云南。', 'rejected': False}}})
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
        live.selected_bean = {'id': 'yunnan'}
        await greeting.maybe_start()
        assert not sent
        live.selected_bean = None
        await greeting.maybe_start()
        live.selected_bean = {'id': 'yunnan'}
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
@pytest.mark.parametrize('bean', ['云南的豆子', '云南豆子', '这个云南的豆子'])
def test_temporal_qualifier_stays_inside_complete_unique_order(qualifier, skeleton, bean):
    live, chosen = selection_live()
    text = skeleton.format(time=qualifier, bean=bean)
    asyncio.run(say_to_selection(live, text, 'qualified-order'))
    assert chosen == ['yunnan_catimor']


@pytest.mark.parametrize('text', [
    '我今天不想喝云南的豆子。',
    '我今天想喝云南的豆子？',
    '如果我今天想喝云南的豆子可以吗？',
    '我今天想喝云南还是哥伦比亚的豆子。',
    '我今天想喝云南的豆子会不会苦？',
    '今天云南的豆子怎么样？',
    '他说我今天想喝云南的豆子。',
    '我想喝明天的云南豆子。',
])
def test_temporal_order_keeps_negative_comparison_and_question_boundaries(text):
    live, chosen = selection_live()
    asyncio.run(say_to_selection(live, text, 'qualified-question'))
    assert not chosen


@pytest.mark.parametrize('heard', [True, False])
def test_confirmation_can_accept_only_completed_candidate(heard):
    live, chosen = selection_live()
    async def run():
        await say_to_selection(live, '云南风味如何？', 'ask')
        play_offer(live, complete=heard)
        await say_to_selection(live, '确认可以。', 'yes')
        await say_to_selection(live, '确认可以。', 'yes')
    asyncio.run(run())
    assert chosen == (['yunnan_catimor'] if heard else [])


@pytest.mark.parametrize('text,blocked', [
    ('好嘞，云南孟连卡蒂姆，先把分享壶和滤杯摆好。', True),
    ('云南孟连卡蒂姆，接下来把分享壶和滤杯摆好。', True),
    ('云南孟连卡蒂姆，选好后先把分享壶和滤杯摆好。', False),
    ('一般建议云南孟连卡蒂姆用分享壶和滤杯，先摆好。', False),
    ('云南孟连卡蒂姆，先不要把分享壶和滤杯摆好。', False),
    ('云南孟连卡蒂姆，需要先把分享壶和滤杯摆好吗？', False),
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
        'arguments': {'bean_id': 'yunnan_catimor', 'transcript': text, 'evidence': text, **args}}


def test_native_semantic_fallback_commits_unseen_order_once_with_flat_identity():
    text = '给我冲杯云南产的那款，好不好？'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        assert not chosen and live.choosing_bean
        event = native_selection_tool(text)
        first, second = await asyncio.gather(rtc_omni.choose_from_tool(live, event), rtc_omni.choose_from_tool(live, event))
        assert first['accepted'] and second == first
    asyncio.run(run())
    assert chosen == ['yunnan_catimor']


@pytest.mark.parametrize('text', [
    '给我介绍云南产的那款，好不好？', '不要给我冲杯云南产的那款。',
    '如果给我冲杯云南产的那款，好不好？', '他说给我冲杯云南产的那款。',
    '“给我冲杯云南产的那款，好不好？”', '给我冲杯云南或者哥伦比亚的。',
    '我选云南？', '给我冲杯云南产的会不会苦？', '确认可以。', '就这支。',
])
def test_semantic_tool_cannot_turn_questions_or_unbound_yes_into_orders(text):
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text))
        assert not result['accepted']
    asyncio.run(run())
    assert not chosen


@pytest.mark.parametrize('variant', ['old_input', 'wrong_epoch', 'no_identity', 'fake_transcript', 'wrong_bean', 'fake_evidence', 'extra_turn'])
def test_semantic_tool_requires_native_current_identity_and_real_evidence(variant):
    text = '给我冲杯云南产的那款，好不好？'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        event = native_selection_tool(text)
        if variant == 'old_input': event['input_revision'] = 11
        if variant == 'wrong_epoch': event['epoch'] = 2
        if variant == 'no_identity': del event['configuration_revision']
        if variant == 'fake_transcript': event['arguments']['transcript'] = '我想喝云南'
        if variant == 'wrong_bean': event['arguments']['bean_id'] = 'colombia_caturra'
        if variant == 'fake_evidence': event['arguments']['evidence'] = '我选择云南'
        if variant == 'extra_turn': event['arguments']['turn_id'] = 'fake'
        result = await rtc_omni.choose_from_tool(live, event)
        assert not result['accepted']
    asyncio.run(run())
    assert not chosen


def test_semantic_tool_old_response_after_new_committed_input_is_rejected():
    text = '给我冲杯云南产的那款，好不好？'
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
    text = '给我冲杯云南产的那款，好不好？'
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
    text = '给我冲杯云南产的那款，好不好？'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        accepted = await rtc_omni.choose_from_tool(live, native_selection_tool(text))
        assert accepted['accepted']
        conflict = await rtc_omni.choose_from_tool(live, native_selection_tool(text, bean_id='colombia_caturra'))
        assert not conflict['accepted'] and conflict['reason'] == 'conflicting_replay'
    asyncio.run(run())
    assert chosen == ['yunnan_catimor']


def test_semantic_tool_accepts_only_verbatim_punctuation_normalization():
    text = '麻烦给我冲一杯云南产的那款，好不好？'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        event = native_selection_tool(text)
        event['arguments']['transcript'] = '麻烦给我冲一杯云南产的那款,好不好'
        event['arguments']['evidence'] = event['arguments']['transcript']
        result = await rtc_omni.choose_from_tool(live, event)
        assert result['accepted']
    asyncio.run(run())
    assert chosen == ['yunnan_catimor']


def test_semantic_fallback_cannot_reuse_native_tuple_from_previous_socket():
    text = '麻烦给我冲一杯云南产的那款，好不好？'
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
    assert chosen == ['yunnan_catimor']


@pytest.mark.parametrize('text', [
    '请朗读给我冲杯云南这句话',
    '把给我冲杯云南这几个字写下来',
    '举例：给我冲杯云南',
    '昨天我想喝云南，今天想聊聊天',
    '我以前想喝云南的豆子',
    '复述：麻烦给我冲一杯云南产的那款，好不好？',
    '他昨天说给我冲一杯云南',
])
def test_semantic_tool_full_transcript_rejects_meta_and_historical_orders(text):
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        event = native_selection_tool(text)
        event['arguments']['evidence'] = '给我冲杯云南' if '给我冲杯云南' in text else text
        result = await rtc_omni.choose_from_tool(live, event)
        assert not result['accepted']
    asyncio.run(run())
    assert not chosen


@pytest.mark.parametrize('prefix', ['麻烦', '能麻烦你', '请', '今天', '嗯，麻烦', '麦麦，请'])
def test_semantic_order_allows_bounded_polite_main_utterance_prefix(prefix):
    text = prefix + '给我冲一杯云南产的那款，好不好？'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text))
        assert result['accepted']
    asyncio.run(run())
    assert chosen == ['yunnan_catimor']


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


@pytest.mark.parametrize('last', ['session.ready', 'error'])
def test_warm_prefix_sends_the_camera_configuration_and_bootstrap_jpeg(monkeypatch, last):
    import io
    from PIL import Image
    validate_jpeg = rtc_omni.validate_jpeg
    socket = _ScriptedSocket([
        json.dumps({'type': 'session.created', 'epoch': 1}),
        json.dumps({'type': 'session.updated'}),
        json.dumps({'type': last, 'epoch': 1, 'message': 'warmup'}),
    ])
    seen = {}

    def connect(endpoint, **kwargs):
        seen['endpoint'] = endpoint
        seen['kwargs'] = kwargs
        return _ScriptedConnect(socket)

    monkeypatch.setattr(rtc_omni, 'connect', connect)
    assert asyncio.run(rtc_omni.warm_prefix('ws://omni.test/v1/realtime')) is True
    live = SimpleNamespace(omni_video=True, choosing_bean=True, epoch=1)
    assert seen['endpoint'] == 'ws://omni.test/v1/realtime'
    assert seen['kwargs'] == {
        'proxy': None, 'compression': None, 'max_size': 2 * 1024 * 1024,
        'additional_headers': rtc_omni.omni_headers() or None,
        'open_timeout': 5, 'close_timeout': 2,
    }
    assert socket.sent[0] == rtc_omni.configuration(live)
    assert socket.sent[0]['session']['video_enabled'] is True
    assert [tool['function']['name'] for tool in socket.sent[0]['session']['tools']] == [
        'coffee_state', 'choose_coffee_bean', 'restart_brew', 'confirm_brew_step', 'demonstrate_brew_step']
    frame = socket.sent[1]
    assert frame['type'] == 'input_video_frame.append' and frame['capture_us'] == 0
    image = base64.b64decode(frame['jpeg'])
    validate_jpeg(image)
    with Image.open(io.BytesIO(image)) as picture:
        assert picture.format == 'JPEG' and picture.size == (64, 36)
    assert rtc_omni.client_message(json.dumps(frame)) == frame
    assert socket.closed is True


def test_warm_prefix_returns_false_on_connection_failure_and_timeout(monkeypatch):
    def refuse(*args, **kwargs):
        raise ConnectionError('refused')

    monkeypatch.setattr(rtc_omni, 'connect', refuse)
    assert asyncio.run(rtc_omni.warm_prefix(timeout=0.2)) is False

    class Hang:
        async def __aenter__(self):
            await asyncio.sleep(5)
            return self

        async def __aexit__(self, *args):
            return False

    monkeypatch.setattr(rtc_omni, 'connect', lambda *args, **kwargs: Hang())
    assert asyncio.run(rtc_omni.warm_prefix(timeout=0.05)) is False

    async def cancelled():
        task = asyncio.create_task(rtc_omni.warm_prefix())
        await asyncio.sleep(0)
        task.cancel()
        return await task

    assert asyncio.run(cancelled()) is False


@pytest.mark.parametrize('ending', ['', '。', '！', '，好不好？'])
def test_semantic_directive_terminal_punctuation_preserves_request(ending):
    text = '麻烦给我冲一杯云南产的那款' + ending
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text))
        assert result['accepted']
    asyncio.run(run())
    assert chosen == ['yunnan_catimor']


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
