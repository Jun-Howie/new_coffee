"""Authoritative operation receipts shared by tools, state, and spoken guidance."""
import asyncio
from types import SimpleNamespace

import pytest

from coffee_helper import rtc_omni, server
from coffee_helper.beans import BEANS
from coffee_helper.domain import Coach, Phase, Recipe
from coffee_helper.spoken_confirmation import report
from test_omni_bean_replacement import session
from test_rtc_omni import (
    accepted_semantic_input, native_selection_tool, say_to_selection, selection_live, semantic_live,
)


WASHED = BEANS[0]['id']
NATURAL = BEANS[1]['id']
BRAZIL = BEANS[2]['id']


def tool_names(live):
    return [tool['function']['name'] for tool in rtc_omni.configuration(live)['session']['tools']]


def user(text, revision=7, item='turn'):
    return {'type': 'input_audio_transcription.committed', 'item_id': item,
            'source_identity': {'epoch': 1, 'configuration_revision': 1, 'input_revision': revision},
            'record': {'current': {'text': text, 'rejected': False}}}


def choose_call(text, evidence, bean_id, revision=7):
    return {'type': 'response.tool.call', 'name': rtc_omni.CHOOSE_TOOL_NAME,
            'epoch': 1, 'configuration_revision': 1, 'input_revision': revision,
            'response_id': 'r1',
            'arguments': {'bean_id': bean_id, 'transcript': text, 'evidence': evidence}}


def confirm_call(text, evidence, action, revision=7, round_number=None, response='r1'):
    arguments = {'action': action, 'transcript': text, 'evidence': evidence}
    if round_number is not None:
        arguments['round_number'] = round_number
    return {'type': 'response.tool.call', 'name': rtc_omni.CONFIRM_TOOL_NAME,
            'epoch': 1, 'configuration_revision': 1, 'input_revision': revision,
            'response_id': response, 'arguments': arguments}


def utterance(text, revision=7, response='r1'):
    return {'type': 'response.utterance', 'epoch': 1, 'configuration_revision': 1,
            'input_revision': revision, 'response_id': response, 'text': text}


@pytest.mark.parametrize('text,evidence,target', [
    ('先别冲杏子红茶了，给我换柑橘绿茶这支吧', '给我换柑橘绿茶这支', WASHED),
    ('别用杏子红茶了，给我换柑橘绿茶这支', '给我换柑橘绿茶这支', WASHED),
    ('算了改喝平衡坚果那款', '改喝平衡坚果那款', BRAZIL),
    ('我还是换成柑橘绿茶吧', '换成柑橘绿茶', WASHED),
    ('别用杏子红茶了，给我换柑橘绿茶这支', '别用杏子红茶了，给我换柑橘绿茶这支', WASHED),
])
def test_semantic_replacement_accepts_one_target_after_the_old_bean(text, evidence, target):
    assert rtc_omni.replacement_command(text) is None or target == rtc_omni.replacement_command(text)
    assert rtc_omni.semantic_replacement_allowed(text, evidence, target)


@pytest.mark.parametrize('text,evidence,target', [
    ('换杏子红茶还是柑橘绿茶', '换杏子红茶还是柑橘绿茶', WASHED),
    ('换杏子红茶还是柑橘绿茶', '换杏子红茶还是柑橘绿茶', NATURAL),
    ('给我换柑橘绿茶和杏子红茶', '给我换柑橘绿茶和杏子红茶', WASHED),
    ('别换了，还是杏子红茶', '别换了', NATURAL),
    ('我不换柑橘绿茶', '不换柑橘绿茶', WASHED),
    ('换成柑橘绿茶吗', '换成柑橘绿茶吗', WASHED),
    ('换成柑橘绿茶好不好', '换成柑橘绿茶好不好', WASHED),
    ('如果换成柑橘绿茶', '如果换成柑橘绿茶', WASHED),
    ('假如明天换成柑橘绿茶', '换成柑橘绿茶', WASHED),
    ('他说给我换柑橘绿茶这支', '给我换柑橘绿茶这支', WASHED),
    ('“给我换柑橘绿茶这支”', '给我换柑橘绿茶这支', WASHED),
    ('别用杏子红茶了，给我换柑橘绿茶这支', '柑橘绿茶这支', WASHED),
    ('别用杏子红茶了，给我换柑橘绿茶这支', '给我换杏子红茶这支', WASHED),
])
def test_semantic_replacement_rejects_negation_question_hypothesis_and_ambiguity(text, evidence, target):
    assert not rtc_omni.semantic_replacement_allowed(text, evidence, target)


def test_initial_selection_receipt_is_what_state_reads_back():
    text = '给我冲杯杏子红茶，好不好？'
    live, chosen = semantic_live()
    live.coach = Coach(Recipe())
    live.bean_selection_revision = 0
    live.rtc_observation = SimpleNamespace(read=lambda *_args: {'workflow': {}})

    async def run():
        await accepted_semantic_input(live, text)
        assert live.choosing_bean and not chosen
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text))
        repeat = await rtc_omni.choose_from_tool(live, native_selection_tool(text))
        assert repeat == result
        assert result['accepted'] is True and result['reason'] == 'committed'
        assert result['operation'] == 'select_bean'
        assert result['bean']['id'] == NATURAL
        assert result['bean_selection_revision'] == 0
        assert result['phase'] == 'acquire'
        assert result['step_version'] == (1, 'acquire', 0.0)
        assert result['terminal'] is True and result['next_instruction']
        view = rtc_omni.state(live)
        assert view['last_operation'] == result
        assert view['bean']['id'] == NATURAL and view['choosing_bean'] is False
    asyncio.run(run())
    assert chosen == [NATURAL]


def test_choose_and_confirm_stay_available_for_the_same_connection():
    live = session()
    live.choosing_bean = True
    assert tool_names(live) == ['coffee_state', 'choose_coffee_bean', 'restart_brew', 'confirm_brew_step', 'demonstrate_brew_step']
    live.choosing_bean = False
    live.coach.phase = Phase.PAPER
    assert 'choose_coffee_bean' in tool_names(live)
    assert 'confirm_brew_step' in tool_names(live)
    live.coach.powder_added = True
    assert 'choose_coffee_bean' not in tool_names(live)
    assert 'confirm_brew_step' in tool_names(live)
    assert tool_names(live)[-1] == 'demonstrate_brew_step'


def prepare(monkeypatch, *, phase=Phase.PAPER, since=4.0):
    monkeypatch.setattr(rtc_omni.rtc_relay, 'audit_voice_utterance', lambda *args: None)
    live = session()
    live.resume_needs_confirmation = False
    live.coach.phase = phase
    live.coach.phase_since = since
    live.rtc_observation = SimpleNamespace(read=lambda *_args: {'workflow': {}})
    live.replace_bean = lambda identifier, **kwargs: server.Live.replace_bean(live, identifier, **kwargs)
    return live


def test_natural_replacement_before_grounds_commits_one_receipt(monkeypatch):
    live = prepare(monkeypatch)
    text, evidence = '别用杏子红茶了，给我换柑橘绿茶这支', '给我换柑橘绿茶这支'
    assert rtc_omni.replacement_command(text) is None

    async def run():
        await rtc_omni.committed(live, user(text), connection=None)
        assert live.selected_bean['id'] == NATURAL and getattr(live, 'bean_selection_revision', 0) == 0
        result = await rtc_omni.choose_from_tool(live, choose_call(text, evidence, WASHED))
        repeat = await rtc_omni.choose_from_tool(live, choose_call(text, evidence, WASHED))
        assert result == repeat
        assert result['accepted'] is True and result['reason'] == 'replaced'
        assert result['operation'] == 'replace_bean'
        assert result['bean']['id'] == WASHED
        assert result['bean_selection_revision'] == 1
        assert result['phase'] == 'paper'
        assert result['step_version'] == (1, 'paper', 4.0)
        assert '换成水洗埃塞俄比亚了' in result['reply_instruction']
        assert live.coach.phase == Phase.PAPER and live.coach.phase_since == 4.0
        assert rtc_omni.state(live)['last_operation'] == result
        conflict = await rtc_omni.choose_from_tool(live, choose_call(text, evidence, BRAZIL))
        assert conflict['accepted'] is False
        assert live.bean_selection_revision == 1
    asyncio.run(run())


def test_reconnected_preparation_exposes_choose_and_commits_replacement(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.DRIPPER, since=2.5)
    assert live.choosing_bean is False and 'choose_coffee_bean' in tool_names(live)
    text = '我还是换成柑橘绿茶吧'
    evidence = '换成柑橘绿茶'
    assert rtc_omni.replacement_command(text) is None

    async def run():
        await rtc_omni.committed(live, user(text, revision=3, item='reconnect'), connection=None)
        assert live.selected_bean['id'] == NATURAL
        result = await rtc_omni.choose_from_tool(
            live, choose_call(text, evidence, WASHED, revision=3))
        assert result['accepted'] is True and result['reason'] == 'replaced'
        assert result['operation'] == 'replace_bean'
        assert result['bean']['id'] == WASHED
        assert result['step_version'] == (1, 'dripper', 2.5)
        assert rtc_omni.state(live)['last_operation'] == result
        assert live.coach.phase == Phase.DRIPPER
    asyncio.run(run())


def test_grounds_block_replacement_and_successful_change_claims(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.GROUNDS, since=9.0)
    live.coach.powder_added = True
    text = '嗯，算了，我想换柑橘绿茶这只。'
    evidence = '我想换柑橘绿茶这只'

    async def run():
        await rtc_omni.committed(live, user(text), connection=None)
        assert live.selected_bean['id'] == NATURAL and getattr(live, 'bean_selection_revision', 0) == 0
        result = await rtc_omni.choose_from_tool(live, choose_call(text, evidence, WASHED))
        assert result['accepted'] is False and result['reason'] == 'grounds_already_added'
        assert result['operation'] == 'replace_bean'
        assert result['bean']['id'] == NATURAL
        assert '不要说已经换' in result['reply_instruction']
        assert rtc_omni.state(live)['last_operation'] == result
        gate = rtc_omni.GuidanceGate()
        assert not gate.allow(live, utterance('好，已经换成杏子红茶了。'))
        assert not gate.allow(live, utterance('好嘞，已经换成柑橘绿茶了。', response='r2'))
        assert gate.allow(live, utterance(rtc_omni.GROUNDS_REJECTION, response='r3'))
    asyncio.run(run())


def test_direct_tool_replacement_after_grounds_does_not_claim_success(monkeypatch):
    live = prepare(monkeypatch)
    live.coach.observed_steps['grounds'] = 'spoken'
    text = '先别冲杏子红茶了，给我换柑橘绿茶这支吧'
    evidence = '给我换柑橘绿茶这支'
    live._omni_latest_input = {'text': text, 'key': (1, 1, 7), 'epoch': 1, 'turn': 'manual',
                               'version': None, 'connection': None}
    event = choose_call(text, evidence, WASHED)

    async def run():
        result = await rtc_omni.choose_from_tool(live, event)
        assert result['accepted'] is False and result['reason'] == 'grounds_already_added'
        assert live.selected_bean['id'] == NATURAL
        assert '不要说已经换' in result['reply_instruction']
        gate = rtc_omni.GuidanceGate()
        assert not gate.allow(live, utterance('好，换成柑橘绿茶了。'))
    asyncio.run(run())


def test_confirm_advances_once_and_state_reads_the_same_receipt(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.ACQUIRE, since=1.0)
    published = []

    async def publish():
        published.append(live.coach.phase.value)
    live.publish = publish
    text = '滤杯放好了'
    calls = []
    original = live.coach.confirm_spoken

    def confirm_spoken(*args, **kwargs):
        calls.append((args, kwargs))
        return original(*args, **kwargs)
    live.coach.confirm_spoken = confirm_spoken

    async def run():
        await rtc_omni.committed(live, user(text), connection=None)
        assert live.coach.phase == Phase.PAPER and len(calls) == 1
        result = await rtc_omni.confirm_from_tool(live, confirm_call(text, text, 'dripper_placed'))
        repeat = await rtc_omni.confirm_from_tool(live, confirm_call(text, text, 'dripper_placed'))
        assert result == repeat
        assert result['accepted'] is True and result['reason'] == 'confirmed'
        assert result['operation'] == 'confirm_step'
        assert result['confirmed_action'] == 'dripper_placed'
        assert '禁止说“看到”' in result['reply_instruction']
        assert result['phase'] == 'paper'
        assert result['step_version'] == (1, 'paper', 0.0)
        assert '滤纸' in result['next_instruction']
        assert rtc_omni.state(live)['last_operation'] == result
        assert live.coach.phase == Phase.PAPER and len(calls) == 1 and published == ['paper']
    asyncio.run(run())


def test_confirm_tool_rejects_skip_and_stale_turn(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.ACQUIRE, since=1.0)

    async def run():
        skipped = '咖啡粉加好了'
        live._omni_latest_input = {'text': skipped, 'key': (1, 1, 7), 'epoch': 1,
                                   'turn': 'skip', 'connection': None}
        early = await rtc_omni.confirm_from_tool(live, confirm_call(skipped, skipped, 'grounds_added'))
        assert early['accepted'] is False and early['reason'] == 'step_not_applicable'
        assert early['operation'] == 'confirm_step'
        assert live.coach.phase == Phase.ACQUIRE
        assert '滤杯' in early['next_instruction'] and '不要说已经完成' in early['reply_instruction']
        assert rtc_omni.state(live)['last_operation'] == early
        gate = rtc_omni.GuidanceGate()
        gate.note_input(live, user(skipped))
        gate.note_tool(live, confirm_call(skipped, skipped, 'grounds_added'))
        assert not gate.allow(live, utterance('接下来请加入咖啡粉。', response='skip'))
        assert gate.allow(live, utterance(early['next_instruction'], response='current'))

        live._omni_latest_input = {'text': '我们继续', 'key': (1, 1, 8), 'epoch': 1,
                                   'turn': 'new-turn', 'connection': None}
        late = await rtc_omni.confirm_from_tool(live, confirm_call(skipped, skipped, 'dripper_placed'))
        assert not late['accepted'] and late['reason'] == 'stale_input'
        assert live.coach.phase == Phase.ACQUIRE
    asyncio.run(run())


def test_confirm_before_a_bean_is_selected_does_not_advance():
    live = session()
    live.choosing_bean = True
    live.active = True
    text = '滤杯放好了'
    live._omni_latest_input = {'text': text, 'key': (1, 1, 7), 'epoch': 1,
                               'turn': 'early', 'connection': None}

    async def run():
        result = await rtc_omni.confirm_from_tool(live, confirm_call(text, text, 'dripper_placed'))
        assert result['accepted'] is False and result['reason'] == 'bean_not_selected'
        assert result['operation'] == 'confirm_step'
        assert live.coach.phase == Phase.ACQUIRE
        assert rtc_omni.state(live)['last_operation'] == result
    asyncio.run(run())


def test_same_turn_repeat_confirm_is_intercepted(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.ACQUIRE, since=0.0)
    text = '我已经把滤杯放好了'
    live._omni_latest_input = {'text': text, 'key': (1, 1, 7), 'epoch': 1,
                               'turn': 'spoken-step', 'connection': None}
    gate = rtc_omni.GuidanceGate()
    event = confirm_call(text, '滤杯放好了', 'dripper_placed')
    gate.note_input(live, user(text))

    async def run():
        assert not gate.allow(live, utterance('接着放入滤纸。', response='early'))
        first = await gate.dispatch_tool(live, event, connection=None)
        assert first['accepted'] is True and first['operation'] == 'confirm_step'
        assert first['terminal'] is True and live.coach.phase == Phase.PAPER
        assert gate.allow(live, utterance(first['next_instruction']))
        assert not gate.allow(live, utterance('接下来请开始第一轮注水。', response='later'))
        second = await gate.dispatch_tool(live, event, connection=None)
        assert second == first and live.coach.phase == Phase.PAPER
        third = await gate.dispatch_tool(live, event, connection=None)
        assert third == first and 'r1' in gate.blocked
        assert not gate.allow(live, utterance(first['next_instruction']))
    asyncio.run(run())


def test_custom_words_leave_room_for_the_assistant_name():
    words = rtc_omni.CUSTOM_WORDS
    assert words == [
        '滤纸', '滤杯', '分享壶', '润纸水', '手冲壶', '咖啡粉', '润湿滤纸', '闷蒸',
        '这支', '第一款', '第二款', '第三款', '水洗埃塞', '日晒埃塞',
        '水洗埃塞俄比亚', '日晒埃塞俄比亚', '邦比处理站', '基拉卡处理站',
        '蜜处理', '蜜处理巴西', '达特拉庄园', '黄卡杜艾', '小熊',
    ]
    assert len(words) == 23
    assert len(set(words)) == 23
    assert all(isinstance(word, str) and 1 <= len(word) <= 64 for word in words)
    live = session()
    session_config = rtc_omni.configuration(live)['session']
    assert session_config['custom_words'] == list(words)
    assert session_config['decision_speech_threshold'] == 0.4
    assert session_config['assistant_name'] == ''
    assert session_config['assistant_aliases'] == []
    assert len(words) <= 50
    prompt = session_config['system_prompt']
    assert 'candidate_bean' in prompt and '可以啊' in prompt and '水洗埃塞俄比亚吧' in prompt
    for nickname in ('柑橘绿茶', '杏子红茶', '平衡坚果'):
        assert nickname not in prompt
    assert '不要改写' in prompt
    assert '15克咖啡粉' in prompt
    assert 'brewRecipe' not in prompt


def test_bean_language_folds_homophones_and_classifiers():
    assert rtc_omni.bean_language('今天我想喝柑橘绿茶之汁。') == '今天我想喝柑橘绿茶这支。'
    assert rtc_omni.bean_language('帮比处理店这汁') == '邦比处理站这支'
    assert rtc_omni.bean_language('吉拉卡处理店那只') == '基拉卡处理站那支'
    assert rtc_omni.bean_language('黄卡杜埃那只') == '黄卡杜艾那支'
    assert rtc_omni.bean_ids_in('邦比处理站') == [WASHED]
    assert rtc_omni.bean_ids_in('帮比处理店') == [WASHED]
    assert rtc_omni.bean_ids_in('黄卡杜埃') == [BRAZIL]


def test_shared_ethiopia_and_variety_require_disambiguation():
    assert rtc_omni.bean_ids_in('埃塞') == [WASHED, NATURAL]
    assert rtc_omni.bean_ids_in('埃塞俄比亚') == [WASHED, NATURAL]
    assert rtc_omni.bean_ids_in('74158') == [WASHED, NATURAL]
    assert rtc_omni.bean_ids_in('七四一五八') == [WASHED, NATURAL]
    assert not rtc_omni.semantic_choice_allowed('我选埃塞', '我选埃塞', WASHED)
    assert not rtc_omni.semantic_choice_allowed('我选74158', '我选74158', NATURAL)
    assert rtc_omni.bean_ids_in('水洗埃塞俄比亚') == [WASHED]
    assert rtc_omni.bean_ids_in('日晒埃塞俄比亚') == [NATURAL]
    assert rtc_omni.bean_ids_in('邦比处理站') == [WASHED]
    assert rtc_omni.bean_ids_in('基拉卡处理站') == [NATURAL]


def test_recommendation_preferences_use_the_three_current_beans():
    assert rtc_omni.recommendation_candidate('我喜欢柑橘和绿茶') == WASHED
    assert rtc_omni.recommendation_candidate('想要杏子红茶的甜感') == NATURAL
    assert rtc_omni.recommendation_candidate('想喝低酸平衡的坚果风味') == BRAZIL
    assert rtc_omni.recommendation_candidate('不想喝坚果风味') is None


def test_session_11e8b395_first_sentence_commits_ethiopia_once():
    text = '今天我想喝柑橘绿茶之汁。'
    assert rtc_omni.semantic_choice_allowed(text, '今天我想喝柑橘绿茶之汁', WASHED)
    assert rtc_omni.semantic_choice_allowed(text, '柑橘绿茶之汁', WASHED)
    live, chosen = semantic_live()

    async def run():
        await accepted_semantic_input(live, text)
        result = await rtc_omni.choose_from_tool(
            live, native_selection_tool(text, bean_id=WASHED))
        assert result['accepted'] is True
        assert result['bean']['id'] == WASHED
        assert chosen == [WASHED]
    asyncio.run(run())


@pytest.mark.parametrize('reply', ['可以。', '可以啊。'])
def test_played_digit_offer_accepts_bare_yes(reply):
    live, chosen = selection_live()

    async def run():
        await say_to_selection(live, '今天喝点什么？', 'ask')
        rtc_omni.note_bean_output(live, {
            'type': 'response.utterance', 'utterance_id': 'offer', 'response_id': 'proposal',
            'text': '就选水洗埃塞俄比亚邦比处理站，可以吗？'})
        rtc_omni.note_bean_output(live, {'type': 'playback.completed', 'utterance_id': 'offer'})
        assert live._omni_bean_offer['bean_id'] == WASHED
        await say_to_selection(live, reply, 'yes')
        await say_to_selection(live, reply, 'yes-again')
    asyncio.run(run())
    assert chosen == [WASHED]


def test_proposed_candidate_yes_is_submitted_by_the_choose_tool():
    text = '可以啊。'
    live, chosen = semantic_live()
    live.bean_proposal = WASHED

    async def run():
        await accepted_semantic_input(live, text)
        assert chosen == [] and live.bean_proposal == WASHED
        result = await rtc_omni.choose_from_tool(
            live, native_selection_tool(text, bean_id=WASHED, evidence='可以啊'))
        assert result['accepted'] is True and result['bean']['id'] == WASHED
    asyncio.run(run())
    assert chosen == [WASHED]


def test_ah_i_choose_natural_ethiopia_commits_once():
    text = '啊，我选杏子红茶。'
    assert rtc_omni.semantic_choice_allowed(text, '我选杏子红茶', NATURAL)
    live, chosen = semantic_live()

    async def run():
        await accepted_semantic_input(live, text)
        result = rtc_omni.latest_operation(live)
        assert result['accepted'] is True and result['bean']['id'] == NATURAL
    asyncio.run(run())
    assert chosen == [NATURAL]


@pytest.mark.parametrize('text,evidence,target', [
    ('柑橘绿茶吧', '柑橘绿茶吧', WASHED),
    ('杏子红茶。', '杏子红茶', NATURAL),
    ('邦比处理站！', '邦比处理站', WASHED),
    ('就柑橘绿茶', '就柑橘绿茶', WASHED),
    ('柑橘绿茶这支', '柑橘绿茶这支', WASHED),
    ('给我整一杯平衡坚果', '给我整一杯平衡坚果', BRAZIL),
    ('给我整杯平衡坚果尝尝', '平衡坚果', BRAZIL),
    ('那就基拉卡处理站那款', '基拉卡处理站那款', NATURAL),
    ('尝尝杏子红茶那款', '尝尝杏子红茶那款', NATURAL),
    ('能麻烦冲杯杏子红茶吗', '冲杯杏子红茶', NATURAL),
    ('第一个柑橘绿茶', '柑橘绿茶', WASHED),
    ('邦比处理站', '邦比处理站', WASHED),
    ('帮比处理店', '帮比处理店', WASHED),
    ('不要杏子红茶了，来柑橘绿茶吧', '来柑橘绿茶吧', WASHED),
])
def test_natural_orders_pass_the_anchor_check(text, evidence, target):
    assert rtc_omni.semantic_choice_allowed(text, evidence, target)
    live, chosen = semantic_live()

    async def run():
        await accepted_semantic_input(live, text)
        result = await rtc_omni.choose_from_tool(
            live, native_selection_tool(text, bean_id=target, evidence=evidence))
        assert result['accepted'] is True and result['bean']['id'] == target
    asyncio.run(run())
    assert chosen == [target]


def test_leaving_natural_for_washed_ethiopia_counts_as_replacement():
    text, evidence = '不要杏子红茶了，来柑橘绿茶吧', '来柑橘绿茶吧'
    assert rtc_omni.semantic_replacement_allowed(text, evidence, WASHED)
    assert rtc_omni.semantic_replacement_allowed('啊，算了，换柑橘绿茶之汁', '换柑橘绿茶之汁', WASHED)
    assert rtc_omni.semantic_replacement_allowed('换帮比处理店吧', '换帮比处理店', WASHED)
    assert rtc_omni.semantic_replacement_allowed('啊，我要换成邦比处理站', '换成邦比处理站', WASHED)


@pytest.mark.parametrize('text,evidence,target', [
    ('杏子红茶好喝吗？', '杏子红茶', NATURAL),
    ('柑橘绿茶还是杏子红茶？', '柑橘绿茶', WASHED),
    ('不要杏子红茶', '不要杏子红茶', NATURAL),
    ('不要杏子红茶', '杏子红茶', NATURAL),
    ('他说想喝柑橘绿茶', '想喝柑橘绿茶', WASHED),
    ('确认可以。', '确认可以', NATURAL),
    ('就这支。', '就这支', NATURAL),
])
def test_questions_negation_and_unbound_yes_stay_rejected(text, evidence, target):
    assert not rtc_omni.semantic_choice_allowed(text, evidence, target)
    live, chosen = semantic_live()

    async def run():
        await accepted_semantic_input(live, text)
        result = await rtc_omni.choose_from_tool(
            live, native_selection_tool(text, bean_id=target, evidence=evidence))
        assert result['accepted'] is False
    asyncio.run(run())
    assert chosen == []


def test_unrelated_turn_keeps_the_candidate_until_a_real_refusal():
    live, chosen = selection_live()
    live.bean_proposal = NATURAL

    async def run():
        await say_to_selection(live, '今天风有点大。', 'aside')
        assert live.bean_proposal == NATURAL
        await say_to_selection(live, '不要杏子红茶', 'no')
        assert live.bean_proposal is None
    asyncio.run(run())
    assert chosen == []


@pytest.mark.parametrize('text,bean', [
    ('就选水洗埃塞俄比亚邦比处理站，可以吗？', WASHED),
    ('那咱们冲杏子红茶这支，好吗？', NATURAL),
    ('试试蜜处理巴西达特拉庄园黄卡杜艾，行吗？', BRAZIL),
])
def test_unique_bean_plus_confirmation_tail_arms_the_offer(text, bean):
    live, _chosen = selection_live()
    rtc_omni.note_bean_output(live, {
        'type': 'response.utterance', 'text': text, 'utterance_id': 'offer', 'response_id': 'proposal'})
    assert live._omni_bean_offer is None
    rtc_omni.note_bean_output(live, {'type': 'playback.completed', 'utterance_id': 'offer'})
    assert live._omni_bean_offer['bean_id'] == bean


@pytest.mark.parametrize('text,phase,action', [
    ('杯子和壶都架稳啦', Phase.ACQUIRE, 'dripper_placed'),
    ('弄好了', Phase.DRIPPER, 'dripper_placed'),
    ('纸折好放进去了', Phase.PAPER, 'paper_placed'),
    ('绿植放好了', Phase.PAPER, 'paper_placed'),
    ('滤纸冲湿贴紧了', Phase.RINSE, 'paper_rinsed'),
    ('粉倒进去了', Phase.GROUNDS, 'grounds_added'),
])
def test_natural_step_reports_confirm_the_current_phase(monkeypatch, text, phase, action):
    live = prepare(monkeypatch, phase=phase, since=2.0)
    live._omni_latest_input = {'text': text, 'key': (1, 1, 7), 'epoch': 1,
                               'turn': 'natural-step', 'connection': None}

    async def run():
        result = await rtc_omni.confirm_from_tool(live, confirm_call(text, text, action))
        assert result['accepted'] is True and result['confirmed_action'] == action
        assert live.coach.phase != phase
    asyncio.run(run())


def test_natural_pour_and_drawdown_reports(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.FIRST, since=3.0)
    live.coach.powder_added = True
    live.coach.pending_actions.clear()
    pour = '这一圈注完了'
    live._omni_latest_input = {'text': pour, 'key': (1, 1, 7), 'epoch': 1,
                               'turn': 'pour', 'connection': None}

    async def run():
        missed = await rtc_omni.confirm_from_tool(live, confirm_call(pour, '停水了', 'pour_ended'))
        assert missed['accepted'] is False and missed['detail'] == 'pour_round_required'
        wrong = await rtc_omni.confirm_from_tool(live, confirm_call(pour, pour, 'pour_ended', round_number=2))
        assert not wrong['accepted'] and wrong['detail'] == 'unexpected_pour_round'
        result = await rtc_omni.confirm_from_tool(live, confirm_call(pour, '停水了', 'pour_ended', round_number=1))
        assert result['accepted'] is True and result['confirmed_action'] == 'pour_ended'
        assert live.coach.phase == Phase.WAIT
    asyncio.run(run())

    finish = '全都滴完了'
    done = prepare(monkeypatch, phase=Phase.DRAIN, since=8.0)
    done.coach.pour_count = done.coach.recipe.pours
    done.coach.pour_started = None
    done.coach.resume_pending = False
    done._omni_latest_input = {'text': finish, 'key': (1, 1, 7), 'epoch': 1,
                               'turn': 'finish', 'connection': None}

    async def finish_run():
        result = await rtc_omni.confirm_from_tool(done, confirm_call(finish, finish, 'brew_finished'))
        assert result['accepted'] is True and done.coach.phase == Phase.DONE
    asyncio.run(finish_run())


def test_rinse_reset_phrase_advances_when_the_paper_is_already_good(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.DISCARD, since=5.0)
    live.coach.quality_confirmed = True
    live.coach.pending_actions.discard('paper_checked')
    text = '水倒干净把滤杯架回去了'
    live._omni_latest_input = {'text': text, 'key': (1, 1, 7), 'epoch': 1,
                               'turn': 'reset', 'connection': None}

    async def run():
        result = await rtc_omni.confirm_from_tool(live, confirm_call(text, text, 'rinse_prepared'))
        assert result['accepted'] is True and result['confirmed_action'] == 'rinse_prepared'
        assert live.coach.phase == Phase.GROUNDS
    asyncio.run(run())


def restart_call(text, evidence, bean_id=None, revision=7, response='r1'):
    arguments = {'transcript': text, 'evidence': evidence}
    if bean_id is not None:
        arguments['bean_id'] = bean_id
    return {'type': 'response.tool.call', 'name': rtc_omni.RESTART_TOOL_NAME,
            'epoch': 1, 'configuration_revision': 1, 'input_revision': revision,
            'response_id': response, 'arguments': arguments}


def arm_restart(live):
    sent = []

    async def send(value):
        sent.append(value)
    live.send = send
    live.restart_cup = lambda identifier=None, **kwargs: server.Live.restart_cup(live, identifier, **kwargs)
    return sent


@pytest.mark.parametrize('text,evidence,target', [
    ('算了吧，我想喝柑橘绿茶这个。', '算了吧，我想喝柑橘绿茶这个', WASHED),
    ('算了吧，我想喝柑橘绿茶这个。', '我想喝柑橘绿茶这个', WASHED),
    ('还是喝平衡坚果吧', '还是喝平衡坚果', BRAZIL),
    ('算了，喝柑橘绿茶吧', '喝柑橘绿茶', WASHED),
    ('不喝杏子红茶了，我想喝柑橘绿茶', '我想喝柑橘绿茶', WASHED),
])
def test_prep_change_of_mind_names_one_new_bean(text, evidence, target):
    assert rtc_omni.replacement_command(text) == target
    assert rtc_omni.semantic_replacement_allowed(text, evidence, target)


@pytest.mark.parametrize('text', [
    '我想喝杏子红茶。', '不要换成柑橘绿茶。', '如果换成柑橘绿茶呢？', '换成柑橘绿茶好喝吗？',
    '他说换成柑橘绿茶。', '要不换成柑橘绿茶和杏子红茶吧。',
])
def test_plain_order_and_existing_guards_do_not_replace(text):
    assert rtc_omni.replacement_command(text) is None


@pytest.mark.parametrize('text,target', [
    ('算了吧，我想喝柑橘绿茶这个。', WASHED),
    ('还是喝平衡坚果吧', BRAZIL),
])
def test_natural_prep_change_commits_by_speech_and_tool(monkeypatch, text, target):
    live = prepare(monkeypatch)
    evidence = '我想喝柑橘绿茶这个' if target == WASHED else '还是喝平衡坚果'

    async def run():
        await rtc_omni.committed(live, user(text), connection=None)
        assert live.selected_bean['id'] == target and live.bean_selection_revision == 1
        result = await rtc_omni.choose_from_tool(live, choose_call(text, evidence, target))
        assert result['accepted'] is True and result['reason'] == 'replaced'
        assert result['operation'] == 'replace_bean' and result['bean']['id'] == target
        assert result['terminal'] is True
        plain = '我想喝杏子红茶。'
        await rtc_omni.committed(live, user(plain, revision=8, item='plain'), connection=None)
        assert live.selected_bean['id'] == target and live.bean_selection_revision == 1
        rejected = await rtc_omni.choose_from_tool(live, choose_call(plain, '我想喝杏子红茶', NATURAL, revision=8))
        assert rejected['accepted'] is False
        assert live.selected_bean['id'] == target
    asyncio.run(run())


def test_publish_keeps_open_selection_when_no_bean_is_selected():
    sent = []

    async def send(value):
        sent.append(value)
    live = SimpleNamespace(preview_only=False, choosing_bean=True, selected_bean=None,
                           coach=Coach(Recipe()), bean_selection_revision=2, send=send,
                           stats={'previews': 0, 'details': 0, 'bytes': 0})
    asyncio.run(server.Live.publish(live))
    state = sent[0]['state']
    assert state['choosing_bean'] is True and state['bean'] is None and state['phase'] == 'choose_bean'
    assert state['bean_selection_revision'] == 2 and state['bean_change_allowed'] is False


def test_restart_cup_resets_grounds_and_first_pour_without_a_new_epoch(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.GROUNDS, since=6.0)
    sent = arm_restart(live)
    live.coach.powder_added = True
    live.coach.observed_steps['grounds'] = 'spoken'
    live.coach.clock = 15
    live.coach.history.append(object())
    live.epoch = 4
    previous = live.coach

    async def run():
        assert await server.Live.restart_cup(live, None, epoch=4, turn='back-to-menu')
        assert await server.Live.restart_cup(live, None, epoch=4, turn='back-to-menu')
        assert live.epoch == 4 and live.bean_selection_revision == 1
        assert live.choosing_bean is True and live.selected_bean is None
        assert live.coach is not previous and live.coach.clock == 0 and live.coach.phase == Phase.ACQUIRE
        assert live.coach.powder_added is False and live.coach.pour_count == 0
        assert live.coach.history == [] and live.coach.observed_steps == {}
        assert sent[0]['type'] == 'cup_restarted' and sent[0]['choosing_bean'] is True
        assert sent[0]['bean'] is None and sent[0]['revision'] == 1
        live.coach.phase = Phase.FIRST
        live.coach.powder_added = True
        live.coach.pour_count = 1
        live.choosing_bean = False
        live.selected_bean = BEANS[1]
        assert await server.Live.restart_cup(live, WASHED, epoch=4, turn='fresh-ethiopia')
        assert live.epoch == 4 and live.bean_selection_revision == 2
        assert live.choosing_bean is False and live.selected_bean['id'] == WASHED
        assert live.coach.phase == Phase.ACQUIRE and live.coach.clock == 0
        assert live.coach.powder_added is False and live.coach.pour_count == 0
        assert sent[-1]['type'] == 'cup_restarted' and sent[-1]['bean']['id'] == WASHED
        assert sent[-1]['choosing_bean'] is False and sent[-1]['revision'] == 2
    asyncio.run(run())


@pytest.mark.parametrize('text,target', [
    ('重新选豆', None),
    ('重新选一下豆', None),
    ('重开一杯', None),
    ('从头开始', None),
    ('这杯不冲了', None),
    ('放弃这杯', None),
    ('重开一杯，换柑橘绿茶', WASHED),
    ('重开一杯换柑橘绿茶', WASHED),
    ('重新来一杯，喝平衡坚果吧', BRAZIL),
])
def test_restart_command_accepts_one_explicit_order(text, target):
    assert rtc_omni.restart_command(text) == (True, target)


@pytest.mark.parametrize('text', [
    '不要重来', '别重开一杯', '要重开吗？', '能重选吗？', '如果重开一杯',
    '他说这杯重来', '重开一杯，换柑橘绿茶和杏子红茶', '我想喝杏子红茶。',
])
def test_restart_command_rejects_negation_question_and_multiple_beans(text):
    assert rtc_omni.restart_command(text) is None


def test_voice_restart_fast_path_and_tool_share_one_receipt(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.PAPER, since=4.0)
    sent = arm_restart(live)
    previous = live.coach
    text = '重新选豆'

    async def run():
        await rtc_omni.committed(live, user(text), connection=None)
        assert live.choosing_bean is True and live.selected_bean is None
        assert live.coach is not previous and live.coach.phase == Phase.ACQUIRE and live.epoch == 1
        receipt = live._omni_latest_input['last_operation']
        assert receipt['operation'] == 'restart_cup' and receipt['reason'] == 'restarted'
        assert receipt['accepted'] is True and receipt['terminal'] is True and receipt['phase'] == 'choose_bean'
        assert '回到选豆' in receipt['reply_instruction']
        tool = await rtc_omni.restart_from_tool(live, restart_call(text, text))
        assert tool == receipt and live.bean_selection_revision == 1
        assert sent[0]['type'] == 'cup_restarted'
        gate = rtc_omni.GuidanceGate()
        gate.note_input(live, user(text))
        assert gate.allow(live, utterance('好，重新开始。今天想喝哪支咖啡？'))
    asyncio.run(run())


def test_voice_restart_can_start_the_named_bean_immediately(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.DRIPPER, since=2.0)
    arm_restart(live)
    text = '重开一杯，换柑橘绿茶'

    async def run():
        await rtc_omni.committed(live, user(text, revision=4, item='fresh'), connection=None)
        assert live.choosing_bean is False and live.selected_bean['id'] == WASHED
        assert live.coach.phase == Phase.ACQUIRE and live.coach.powder_added is False and live.epoch == 1
        receipt = live._omni_latest_input['last_operation']
        assert receipt['operation'] == 'restart_cup' and receipt['bean']['id'] == WASHED
        assert '选好新豆' in receipt['reply_instruction'] and '滤杯' in receipt['reply_instruction']
        tool = await rtc_omni.restart_from_tool(live, restart_call(text, text, WASHED, revision=4))
        assert tool == receipt
        gate = rtc_omni.GuidanceGate()
        gate.note_input(live, user(text, revision=4, item='fresh'))
        assert gate.allow(live, utterance(receipt['reply_instruction'], revision=4))
    asyncio.run(run())


def test_restart_tool_alone_accepts_the_phrase_and_post_grounds_yes(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.FIRST, since=9.0)
    arm_restart(live)
    live.coach.powder_added = True
    live.coach.pour_count = 1
    live.coach.observed_steps['grounds'] = 'spoken'
    text = '重新选豆'
    live._omni_user_sequence = 2
    live._omni_latest_input = {'text': text, 'key': (1, 1, 7), 'epoch': 1, 'turn': 'omni:direct',
                               'connection': None}

    async def run():
        result = await rtc_omni.restart_from_tool(live, restart_call(text, text))
        assert result['accepted'] is True and result['operation'] == 'restart_cup'
        assert result['reason'] == 'restarted' and result['terminal'] is True
        assert live.choosing_bean is True and live.coach.phase == Phase.ACQUIRE
        assert live.coach.powder_added is False and live.epoch == 1
        repeat = await rtc_omni.restart_from_tool(live, restart_call(text, text))
        assert repeat == result
    asyncio.run(run())

    confirmed = prepare(monkeypatch, phase=Phase.FIRST, since=9.0)
    arm_restart(confirmed)
    confirmed.coach.powder_added = True
    confirmed.coach.pour_count = 1
    confirmed._omni_user_sequence = 1
    rtc_omni.note_bean_output(confirmed, {
        'type': 'response.utterance', 'text': '这杯已经加粉了，要放弃这杯，重开一杯柑橘绿茶吗？',
        'utterance_id': 'ask', 'response_id': 'ask-1'})
    rtc_omni.note_bean_output(confirmed, {
        'type': 'playback.completed', 'utterance_id': 'ask', 'response_id': 'ask-1'})
    assert confirmed._omni_restart_offer['bean_id'] == WASHED
    answer = '好'
    confirmed._omni_latest_input = {'text': answer, 'key': (1, 1, 8), 'epoch': 1, 'turn': 'omni:yes',
                                    'connection': None}
    confirmed._omni_user_sequence = 2

    async def confirm():
        result = await rtc_omni.restart_from_tool(confirmed, restart_call(answer, answer, WASHED, revision=8))
        assert result['accepted'] is True and result['operation'] == 'restart_cup'
        assert result['bean']['id'] == WASHED and confirmed.epoch == 1
        assert confirmed.coach.phase == Phase.ACQUIRE and confirmed.coach.powder_added is False
        spoken = await rtc_omni.committed(confirmed, user('好的', revision=9, item='again'), connection=None)
        assert spoken is None
        assert confirmed.selected_bean['id'] == WASHED
    asyncio.run(confirm())


def test_post_grounds_yes_fast_path_returns_to_bean_selection(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.GROUNDS, since=5.0)
    arm_restart(live)
    live.coach.powder_added = True
    live.coach.observed_steps['grounds'] = 'spoken'
    rtc_omni.note_bean_output(live, {
        'type': 'response.utterance', 'text': '咖啡粉已经加好了，要放弃这杯重开吗？',
        'utterance_id': 'ask', 'response_id': 'ask-2'})
    rtc_omni.note_bean_output(live, {
        'type': 'playback.completed', 'utterance_id': 'ask', 'response_id': 'ask-2'})
    assert live._omni_restart_offer['bean_id'] is None

    async def run():
        await rtc_omni.committed(live, user('可以', revision=6, item='yes-open'), connection=None)
        receipt = live._omni_latest_input['last_operation']
        assert receipt['operation'] == 'restart_cup' and receipt['accepted'] is True
        assert receipt['phase'] == 'choose_bean' and live.choosing_bean is True
        assert live.selected_bean is None and live.coach.powder_added is False and live.epoch == 1
        tool = await rtc_omni.restart_from_tool(live, restart_call('可以', '可以', revision=6))
        assert tool == receipt
        gate = rtc_omni.GuidanceGate()
        gate.note_input(live, user('可以', revision=6, item='yes-open'))
        assert gate.allow(live, utterance('好，这杯重来。今天想喝哪支咖啡？', revision=6))
    asyncio.run(run())


RINSE_DONE = (
    '你看，我已经润湿滤纸了。',
    '我已经把滤纸冲湿了。',
    '已经润湿啦',
    '我已经润湿滤纸了',
    '滤纸冲湿了',
    '滤纸润湿了',
    '滤纸打湿了',
    '滤纸淋湿了',
    '已经冲湿了',
    '润湿好了',
    '冲湿好了',
)


@pytest.mark.parametrize('text', RINSE_DONE)
@pytest.mark.parametrize('phase', [Phase.RINSE, Phase.PAPER])
def test_spoken_rinse_advances_from_paper_and_rinse(monkeypatch, text, phase):
    assert report(text) == ('paper_rinsed', None)
    assert rtc_omni.controlled_completion(text, phase.value) == ('paper_rinsed', None)
    live = prepare(monkeypatch, phase=phase, since=2.0)
    live.coach.pending_actions.add('paper_checked')
    live._omni_latest_input = {'text': text, 'key': (1, 1, 7), 'epoch': 1,
                               'turn': 'rinse-done', 'connection': None}

    async def run():
        result = await rtc_omni.confirm_from_tool(live, confirm_call(text, text, 'paper_rinsed'))
        assert result['accepted'] is True and result['confirmed_action'] == 'paper_rinsed'
        assert live.coach.phase == Phase.DISCARD
        assert live.coach.quality_confirmed is True
        assert 'paper_checked' not in live.coach.pending_actions
        if phase == Phase.PAPER:
            assert live.coach.observed_steps['paper'] == 'user_confirmed'
    asyncio.run(run())


@pytest.mark.parametrize('phase', [Phase.RINSE, Phase.PAPER])
def test_spoken_rinse_overrides_a_dry_looking_frame(monkeypatch, phase):
    text = '我已经把滤纸冲湿了。'
    live = prepare(monkeypatch, phase=phase, since=3.0)
    live.omni_stage = True
    live.omni_preparation_override = None
    live.omni_visual = {
        'received': rtc_omni.time.monotonic(),
        'proof': {'facts': {'paper_wet': 'no'}, 'source_t': 1},
    }
    live._omni_latest_input = {'text': text, 'key': (1, 1, 7), 'epoch': 1,
                               'turn': 'rinse-despite-dry-frame', 'connection': None}

    async def run():
        result = await rtc_omni.confirm_from_tool(live, confirm_call(text, text, 'paper_rinsed'))
        assert result['accepted'] is True and result['confirmed_action'] == 'paper_rinsed'
        assert live.coach.phase == Phase.DISCARD
        assert live.omni_preparation_override == 'discard_rinse'
    asyncio.run(run())


def test_a_definite_wet_frame_still_owns_the_rinse_step(monkeypatch):
    text = '我已经把滤纸冲湿了。'
    live = prepare(monkeypatch, phase=Phase.RINSE, since=3.0)
    live.omni_stage = True
    live.omni_preparation_override = None
    live.omni_visual = {
        'received': rtc_omni.time.monotonic(),
        'proof': {'facts': {'paper_wet': 'yes'}, 'source_t': 1},
    }
    assert rtc_omni.accept_step_report(live, 'paper_rinsed', turn_id='wet-frame', round_number=None) is False
    assert live.coach.phase == Phase.RINSE
    assert live.omni_preparation_override is None


@pytest.mark.parametrize('text', ['滤纸润湿了吗？', '还没润湿滤纸', '准备润湿滤纸', '“滤纸润湿了”'])
@pytest.mark.parametrize('phase', [Phase.RINSE, Phase.PAPER])
def test_rinse_questions_and_negations_do_not_advance(monkeypatch, text, phase):
    assert report(text) is None
    assert rtc_omni.controlled_completion(text, phase.value) is None
    live = prepare(monkeypatch, phase=phase, since=2.0)
    live.omni_stage = True
    asyncio.run(rtc_omni.committed(live, user(text)))
    assert live.coach.phase == phase
    assert 'confirmed_action' not in live._omni_latest_input



@pytest.mark.parametrize('text,phase,expected_phase', [
    ('你看一下，我现在都已经把滤纸润湿了。', Phase.PAPER, Phase.DISCARD),
    ('你看到没有？我已经冲湿了。', Phase.PAPER, Phase.DISCARD),
    ('你看到没有？我已经冲湿了。', Phase.RINSE, Phase.DISCARD),
    ('好，我已经倒掉了，又放回来了。', Phase.DISCARD, Phase.GROUNDS),
])
def test_session_03900402_clause_confirmations_advance_coach(monkeypatch, text, phase, expected_phase):
    live = prepare(monkeypatch, phase=phase, since=2.0)
    if phase == Phase.DISCARD:
        live.coach.quality_confirmed = True
    asyncio.run(rtc_omni.committed(live, user(text, item='c-' + phase.value + text)))
    assert live.coach.phase == expected_phase


def test_session_03900402_confirmation_with_question_negation_stays_rejected():
    assert report('你看到没有？我还没冲湿。') is None
    assert rtc_omni.controlled_completion('确认好了呀，我都放好了。', 'paper') == ('paper_placed', None)


def test_filter_water_then_return_advances_discard_to_grounds(monkeypatch):
    assert report('我也倒掉滤纸水了。') == ('rinse_discarded', None)
    assert report('我已经倒掉滤纸水了，现在呢？') == ('rinse_discarded', None)
    assert report('倒掉滤纸水了吗？') is None
    assert rtc_omni.controlled_completion('我放回来了呀。', 'discard_rinse') == ('dripper_returned', None)
    assert rtc_omni.controlled_completion('放回来了', 'discard_rinse') == ('dripper_returned', None)
    assert rtc_omni.controlled_completion('放回去了。', 'discard_rinse') == ('dripper_returned', None)
    assert rtc_omni.controlled_completion('我放回来了呀。', 'paper') is None
    assert rtc_omni.controlled_completion('倒掉滤纸水了吗？', 'discard_rinse') is None

    live = prepare(monkeypatch, phase=Phase.DISCARD, since=2.0)
    live.coach.quality_confirmed = True

    async def poured_then_returned():
        await rtc_omni.committed(live, user('我也倒掉滤纸水了。', item='filter-water'))
        assert live.coach.phase == Phase.DISCARD
        assert live.coach.disposal_confirmed and not live.coach.dripper_returned
        await rtc_omni.committed(live, user('我放回来了呀。', item='put-back'))
        assert live.coach.phase == Phase.GROUNDS
    asyncio.run(poured_then_returned())

    other = prepare(monkeypatch, phase=Phase.DISCARD, since=2.0)
    other.coach.quality_confirmed = True

    async def question_stays_then_prompt_counts():
        await rtc_omni.committed(other, user('倒掉滤纸水了吗？', item='ask-water'))
        assert other.coach.phase == Phase.DISCARD
        assert not other.coach.disposal_confirmed and not other.coach.dripper_returned
        await rtc_omni.committed(other, user('我已经倒掉滤纸水了，现在呢？', item='water-now'))
        assert other.coach.disposal_confirmed and other.coach.phase == Phase.DISCARD
        await rtc_omni.committed(other, user('放回去了', item='put-back-plain'))
        assert other.coach.phase == Phase.GROUNDS
    asyncio.run(question_stays_then_prompt_counts())


@pytest.mark.parametrize('text,phase,stage', [
    ('你演示一下怎么润湿滤纸。', None, 'rinse'),
    ('演示一下怎么放滤纸', None, 'place_paper'),
    ('示范一下怎么倒咖啡粉', None, 'add_grounds'),
    ('演示一下怎么倒咖啡粉', None, 'add_grounds'),
    ('演示怎么倒掉润纸水', None, 'discard_rinse'),
    ('演示一下怎么注水', None, 'pour'),
    ('演示一下怎么闷蒸', None, 'bloom'),
    ('小熊演示一下', 'grounds', 'add_grounds'),
    ('再演示一遍', 'rinse', 'rinse'),
    ('可以再演示一遍吗？', 'paper', 'place_paper'),
    ('重新演示一下', 'paper', 'place_paper'),
    ('我已经润湿滤纸了', 'rinse', None),
    ('怎么润湿滤纸', 'rinse', None),
])
def test_demonstrate_command_resolves_an_explicit_replay(text, phase, stage):
    assert rtc_omni.demonstrate_command(text, phase) == stage


def test_voice_fast_path_demonstrates_without_advancing_phase(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.PAPER, since=2.0)
    sent = []

    async def send(value):
        sent.append(value)

    live.send = send
    since = live.coach.phase_since

    async def run():
        event = user('你演示下一步放滤纸。', item='demo-rinse')
        gate = rtc_omni.GuidanceGate()
        await rtc_omni.committed(live, event)
        gate.note_input(live, event)
        assert gate.checked[rtc_omni.source_key(event)] == gate.phase(live)
    asyncio.run(run())
    assert sent == [{'type': 'stage_demo', 'stage_id': 'place_paper', 'source': 'voice_fast_path'}]
    assert live.coach.phase == Phase.PAPER and live.coach.phase_since == since


def test_back_one_step_uses_the_phase_at_transcription_and_is_idempotent(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.GROUNDS)
    live.rollback_brew_step = lambda target, **kwargs: server.Live.rollback_brew_step(live, target, **kwargs)
    request = '回撤到上一步'

    async def run():
        await rtc_omni.committed(live, user(request))
        assert live.coach.phase == Phase.DISCARD
        receipt = await rtc_omni.rollback_from_tool(live, {**user(request), 'arguments': {
            'target_phase': 'discard_rinse', 'transcript': request, 'evidence': request}})
        assert receipt['accepted'] and live.coach.phase == Phase.DISCARD
        assert rtc_omni.preparation_correction('如果回到上一步呢？', 'grounds') is None

    asyncio.run(run())


def test_repeat_keeps_the_heard_round_when_a_late_tool_requests_another_step(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.NEXT, since=2.0)
    live.coach.pour_count = 1
    sent = []

    async def send(value):
        sent.append(value)

    live.send = send

    async def run():
        await rtc_omni.committed(live, user('再演示一遍'))
        live.coach.phase = Phase.DRAIN
        result = await rtc_omni.GuidanceGate().dispatch_tool(live, {
            'name': rtc_omni.DEMONSTRATE_TOOL_NAME, **user('')['source_identity'],
            'arguments': {'stage_id': 'drawdown'},
        }, connection=None)
        assert result['stage_id'] == 'pour'
        assert sent == [{'type': 'stage_demo', 'stage_id': 'pour', 'source': 'voice_fast_path', 'round': 2, 'startFrom': 'begin'}]

    asyncio.run(run())


def test_demonstrate_tool_broadcasts_and_leaves_phase_unchanged(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.RINSE, since=2.0)
    sent = []

    async def send(value):
        sent.append(value)

    live.send = send
    since = live.coach.phase_since
    event = {'type': 'response.tool.call', 'name': rtc_omni.DEMONSTRATE_TOOL_NAME,
             'epoch': 1, 'configuration_revision': 1, 'input_revision': 7,
             'response_id': 'demo', 'arguments': {'stage_id': 'current', 'reason': '再看一遍'}}

    async def run():
        gate = rtc_omni.GuidanceGate()
        result = await gate.dispatch_tool(live, event, connection=None)
        assert result['ok'] is True and result['stage_id'] == 'rinse'
        assert gate.checked[(1, 1, 7)] == gate.phase(live)
        assert result['note'] == (
            '你自己已在屏幕上开始演示该手冲动作，请用第一人称简短口头配合讲解，例如“我这就给你演示一下……”，'
            '不要用第三人称说“让小熊演示”，也不要说自己没法演示。')
    asyncio.run(run())
    assert sent == [{'type': 'stage_demo', 'stage_id': 'rinse', 'source': 'tool'}]
    assert live.coach.phase == Phase.RINSE and live.coach.phase_since == since


@pytest.mark.parametrize('text', [
    '你会给我示范一下吗？', '你帮我演示一下吧。', '你演示一下怎么加咖啡粉。',
    '演示一下怎么闷蒸。', '你会示范吗？',
])
def test_native_demo_and_speech_share_the_step_at_request_time(monkeypatch, text):
    live = prepare(monkeypatch)
    live.omni_stage = True
    sent = []
    logs = []

    async def send(event):
        sent.append(event)

    live.send = send
    live.log_voice_session = lambda name, **fields: logs.append((name, fields))

    async def run():
        gate = rtc_omni.GuidanceGate()
        command = user(text)
        await rtc_omni.committed(live, command)
        gate.note_input(live, command)
        assert live.coach.phase == Phase.PAPER
        live.coach.phase = Phase.RINSE
        result = await gate.dispatch_tool(live, {
            'type': 'response.tool.call', 'name': rtc_omni.DEMONSTRATE_TOOL_NAME,
            **command['source_identity'], 'arguments': {'stage_id': 'bloom'},
        }, connection=None)
        assert result['stage_id'] == 'place_paper' and result['phase'] == 'paper'
        assert '把滤纸撑开，放进滤杯并贴住杯壁。' in result['reply_instruction']
        base = {'type': 'response.utterance', **command['source_identity']}
        assert gate.allow(live, {**base, 'response_id': 'aligned',
            'text': '我来演示这一步，把滤纸撑开，放进滤杯并贴住杯壁。'})
        assert not gate.allow(live, {**base, 'response_id': 'jumped',
            'text': '我这就给你演示一下闷蒸。'})
        assert not gate.allow(live, {**base, 'response_id': 'wrong-grounds',
            'text': '我这就演示一下把咖啡粉倒进滤杯。'})

    asyncio.run(run())
    assert sent == [{'type': 'stage_demo', 'stage_id': 'place_paper', 'source': 'voice_fast_path', 'phase': 'paper'}]
    assert logs[0] == ('stage_demo', dict(stage='place_paper', phase='paper', reason='voice_fast_path', round=None))


@pytest.mark.parametrize('statement', [
    '好嘞，滤纸放好了，下一步咱们用热水把滤纸冲湿，让它完全贴紧杯壁。',
    '我看到你正在用细嘴壶往滤杯里注水，滤纸已经被水打湿贴住杯壁啦。',
    '下一步咱们把滤杯拿下来，把分享壶里的洗纸水倒掉，再把滤杯架回去。',
    '好嘞，洗纸水倒掉啦，下一步把咖啡粉倒进滤杯里。',
    '水倒好了，现在可以加咖啡粉啦，大概十五克左右，倒进滤杯里。',
    '咖啡粉已经倒好换平啦，下一步是闷蒸，先倒一点点热水把粉全部打湿，等个三十秒。',
    '接下来咱们开始闷蒸，好吗？',
])
def test_native_stage_rejects_actual_paper_phase_audio_that_skipped_ahead(monkeypatch, statement):
    live = prepare(monkeypatch)
    live.omni_stage = True
    gate = rtc_omni.GuidanceGate()
    assert not gate.allow(live, {'type': 'response.utterance', 'response_id': 'voice', 'text': statement})
    assert not gate.allow(live, {'type': 'response.audio.delta', 'response_id': 'voice'})
    assert gate.allow(live, {'type': 'response.utterance', 'response_id': 'concept',
                            'text': '一般来说，闷蒸可以帮助排出咖啡粉内的二氧化碳。'})
    assert live.coach.phase == Phase.PAPER


def test_native_dose_question_before_grounds_has_current_recipe_answer(monkeypatch):
    live = prepare(monkeypatch)
    live.omni_stage = True
    gate = rtc_omni.GuidanceGate()

    async def run():
        event = user('我要倒多少的粉呀？')
        await rtc_omni.committed(live, event)
        gate.note_input(live, event)
        source = event['source_identity']
        result = await gate.dispatch_tool(live, {'type': 'response.tool.call', **source,
            'name': rtc_omni.TOOL_NAME, 'arguments': {}}, connection=None)
        assert result['phase'] == 'paper' and result['dose_grams'] == 15
        assert result['reply_instruction'] == '直接简短回复：本杯配方用15克咖啡粉。'
        base = {'type': 'response.utterance', **source}
        assert not gate.allow(live, {**base, 'response_id': 'wrong-number', 'text': '二十克就可以。'})
        assert gate.allow(live, {**base, 'response_id': 'recipe', 'text': '本杯配方用十五克咖啡粉。'})

    asyncio.run(run())


def test_state_prompt_and_instruction_use_the_live_recipe(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.GROUNDS)
    live.coach.recipe = Recipe(
        dose_grams=18, water_temperature_c=92, total_water_grams=300,
        pour_water_grams=(60, 140, 100), total_duration_seconds=180,
        grind='中细研磨', water_flow='中水流', dripper='V60滤杯',
        filter_paper='Mola滤纸')
    view = rtc_omni.state(live)
    assert view['dose_grams'] == 18
    assert view['pour_water_grams'] == [60, 140, 100]
    assert view['pour_targets_grams'] == [60, 200, 300]
    assert view['water_temperature_c'] == 92
    assert view['total_water_grams'] == 300
    assert view['total_duration_seconds'] == 180
    assert view['recipe'] == {key: view[key] for key in view['recipe']}
    assert '18克咖啡粉' in rtc_omni.brew_instruction(live)
    prompt = rtc_omni.configuration(live)['session']['system_prompt']
    assert '本杯固定18克咖啡粉、92°C水、总300克' in prompt
    assert '三段60/140/100克' in prompt
    assert '总时长3分内' in prompt


def test_stage_report_with_followup_can_commit_after_state_read(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.RINSE)
    live.omni_stage = True
    gate = rtc_omni.GuidanceGate()

    async def run():
        event = user('滤纸弄湿了，下一步呢？')
        await rtc_omni.committed(live, event)
        gate.note_input(live, event)
        call = {'type': 'response.tool.call', 'source_identity': event['source_identity']}
        state = await gate.dispatch_tool(live, {**call, 'name': rtc_omni.TOOL_NAME,
                                               'arguments': {}}, connection=None)
        assert state['phase'] == 'rinse'
        confirmation = {**call, 'name': rtc_omni.CONFIRM_TOOL_NAME,
                        'arguments': {'action': 'paper_rinsed'}}
        receipt = await gate.dispatch_tool(live, confirmation, connection=None)
        assert receipt['accepted'] and receipt['phase'] == 'discard_rinse'
        assert await gate.dispatch_tool(live, confirmation, connection=None) == receipt

    asyncio.run(run())


def test_unknown_visual_question_has_grounded_answer_without_tool_call(monkeypatch):
    live = prepare(monkeypatch, phase=Phase.DRIPPER)
    live.omni_stage = True
    gate = rtc_omni.GuidanceGate()

    async def run():
        event = user('我现在做的对吗？')
        await rtc_omni.committed(live, event)
        gate.note_input(live, event)
        source = event['source_identity']
        base = {'type': 'response.utterance', **source}
        assert not gate.allow(live, {**base, 'response_id': 'fabricated',
                                     'text': '滤杯已经架好了，接下来放滤纸。'})
        assert gate.allow(live, {**base, 'response_id': 'current',
                                 'text': '我还没看清。把分享壶放稳，再把滤杯架在壶口。'})
        result = await gate.dispatch_tool(live, {'type': 'response.tool.call', **source,
            'name': rtc_omni.TOOL_NAME, 'arguments': {}}, connection=None)
        assert '画面暂时还不能确认这一步。' in result['reply_instruction']
        assert live.coach.phase == Phase.DRIPPER

    asyncio.run(run())


def test_system_prompt_is_first_person_xiaoxiong():
    config = rtc_omni.configuration(session())['session']
    assert config['assistant_name'] == ''
    assert config['assistant_aliases'] == []
    assert '小熊' in config['custom_words']
    prompt = config['system_prompt']
    assert '你是小熊（咖啡大师小熊）' in prompt
    assert '屏幕上正在做手冲动作的3D小熊就是你自己' in prompt
    assert '我这就给你演示一下' in prompt
    assert 'demonstrate_brew_step' in prompt
    assert '麦麦' not in prompt and '奶油团子' not in prompt
    description = rtc_omni.DEMONSTRATE_TOOL['function']['description']
    assert '我这就给你演示一下' in description
    assert '让小熊演示' in description
    assert '麦麦' not in description and '奶油团子' not in description
    assert '麦麦' not in str(rtc_omni.DEMONSTRATE_TOOL)
    assert '奶油团子' not in str(rtc_omni.DEMONSTRATE_TOOL)


@pytest.mark.parametrize('phase', ['paper', 'rinse'])
def test_charged_homophone_parses_as_rinse_confirmation(phase):
    assert report('我充好了，妹妹。', phase) == ('paper_rinsed', None)
    assert rtc_omni.controlled_completion('我已经充好了', phase) == ('paper_rinsed', None)
    assert report('滤纸充湿了') == ('paper_rinsed', None)


@pytest.mark.parametrize('phase', ['grounds', 'done', 'pouring'])
def test_charged_homophone_does_not_confirm_later_phases(phase):
    assert report('我充好了，妹妹。', phase) is None
    assert rtc_omni.controlled_completion('我充好了，妹妹。', phase) is None
    assert report('冲好了', phase) is None


@pytest.mark.parametrize('reply,basis', [
    ('可以啊，试一试吧。', None), ('可以呀，试一试。', None),
    ('好呀，试一试吧。', None), ('我们试试吧。', 'accept_recommendation'),
    ('听你的，今天就来这一杯。', 'accept_recommendation'),
])
def test_accepts_just_heard_fruity_recommendation_once(reply, basis):
    live, chosen = semantic_live()

    async def run():
        await accepted_semantic_input(live, '我想喝果香的。', revision=11)
        rtc_omni.note_bean_output(live, {
            'type': 'response.utterance', 'utterance_id': 'offer', 'response_id': 'r-offer',
            'epoch': 1, 'configuration_revision': 2, 'input_revision': 11,
            'text': '那试试水洗埃塞俄比亚吧，莓果和樱桃的香气特别突出。'})
        rtc_omni.note_bean_output(live, {'type': 'playback.completed', 'response_id': 'r-offer',
                                         'utterance_id': 'offer'})
        await accepted_semantic_input(live, reply)
        call = native_selection_tool(reply, bean_id=WASHED)
        if basis:
            call['arguments']['basis'] = basis
        receipt = await rtc_omni.choose_from_tool(live, call)
        assert receipt['accepted'] and receipt['phase'] == 'acquire'
        assert await rtc_omni.choose_from_tool(live, call) == receipt
    asyncio.run(run())
    assert chosen == [WASHED]


@pytest.mark.parametrize('reply,candidate,target,detail', [
    ('我们试试吧。', None, WASHED, 'no_current_heard_recommendation'),
    ('我们试试吧。', WASHED, NATURAL, 'recommendation_target_mismatch'),
    ('我们下次再试试吧。', WASHED, WASHED, 'no_present_assent'),
    ('还是先别试了。', WASHED, WASHED, 'no_present_assent'),
    ('我想试试别的。', WASHED, WASHED, 'no_present_assent'),
])
def test_semantic_assent_rejections_explain_the_failed_check(reply, candidate, target, detail):
    live, chosen = semantic_live()

    async def run():
        await accepted_semantic_input(live, reply)
        live._omni_latest_input['heard_offer'] = {'bean_id': candidate}
        call = native_selection_tool(reply, bean_id=target, basis='accept_recommendation')
        receipt = await rtc_omni.choose_from_tool(live, call)
        assert receipt['detail'] == detail
    asyncio.run(run())
    assert not chosen


@pytest.mark.parametrize(('observed', 'age', 'answer'), [
    ('yes', 1, '我看到滤杯架稳在分享壶口。'),
    ('no', 1, '当前画面没有显示滤杯架稳在分享壶口。'),
    ('unknown', 1, '我还没看清滤杯和分享壶口的连接处。可以让我看一下侧面吗？'),
    ('yes', 9, '我还没看清滤杯和分享壶口的连接处。可以让我看一下侧面吗？'),
])
def test_live_dripper_inspection_answer(monkeypatch, observed, age, answer):
    live = prepare(monkeypatch, phase=Phase.DRIPPER)
    live.omni_stage = True
    live.omni_visual = {'received': rtc_omni.time.monotonic() - age,
                        'proof': {'facts': {'dripper_seated': observed}}}
    text = '你有看到我加好滤杯了吗？'
    gate = rtc_omni.GuidanceGate()

    async def run():
        event = user(text)
        await rtc_omni.committed(live, event)
        gate.note_input(live, event)
        call = {'type': 'response.tool.call', **event['source_identity'], 'name': rtc_omni.TOOL_NAME,
                'arguments': {}}
        result = await gate.dispatch_tool(live, call, connection=None)
        assert result['fresh'] == (age < 8)
        assert answer in result['reply_instruction']
        assert rtc_omni.stage_reply_fallback(live, text) == answer
        assert gate.allow(live, utterance(answer))
        assert live.coach.phase == Phase.DRIPPER
    asyncio.run(run())
