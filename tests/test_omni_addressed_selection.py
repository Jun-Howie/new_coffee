import asyncio

import pytest

from coffee_helper import rtc_omni
from test_rtc_omni import semantic_live, accepted_semantic_input, native_selection_tool


@pytest.mark.parametrize('prefix', ['你好，麦麦，', '您好，小熊，', '嗨，咖啡师，', '麦麦，你好，', '你好麦麦，', '你好，麦麦，嗯，'])
@pytest.mark.parametrize('order', ['我想喝杏子红茶这只豆子。', '我今天想选择日晒埃塞的豆子。', '我想选择这个日晒埃塞俄比亚的豆子，可以吗？'])
def test_addressed_greeting_is_shared_by_fast_path_and_semantic_guard(prefix, order):
    text = prefix + order
    assert rtc_omni.selection_command(text) in ('我选杏子红茶', '我选日晒埃塞', '我选日晒埃塞俄比亚')
    assert rtc_omni.semantic_choice_allowed(text, order.rstrip('。'), 'ethiopia_bensa_natural_74158')
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        assert not live.choosing_bean
        event = native_selection_tool(text, evidence=order.rstrip('。'))
        first = await rtc_omni.choose_from_tool(live, event)
        second = await rtc_omni.choose_from_tool(live, event)
        assert first['accepted'] and first['reason'] == 'already_committed' and first == second
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


def test_exact_rejected_native_payload_now_acknowledges_same_fast_commit():
    text = '你好，麦麦，我想喝杏子红茶这只豆子。'
    evidence = '我想喝杏子红茶这只豆子'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text, evidence=evidence))
        assert result['accepted'] and result['bean']['id'] == 'ethiopia_bensa_natural_74158'
        assert live._omni_latest_input['text'] == text
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']


@pytest.mark.parametrize('text,evidence', [
    ('你好，麦麦，我不想喝杏子红茶这只豆子。', '我不想喝杏子红茶这只豆子'),
    ('你好，麦麦，我想喝杏子红茶这只豆子？', '我想喝杏子红茶这只豆子？'),
    ('你好，麦麦，请朗读我想喝杏子红茶这只豆子这句话。', '我想喝杏子红茶这只豆子'),
    ('昨天我想喝杏子红茶，今天想聊天。', '我想喝杏子红茶'),
    ('你好，麦麦，杏子红茶和平衡坚果你更喜欢哪款？', '杏子红茶'),
])
def test_greeting_does_not_make_rejected_main_clause_an_order(text, evidence):
    assert not rtc_omni.semantic_choice_allowed(text, evidence, 'ethiopia_bensa_natural_74158')
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        result = await rtc_omni.choose_from_tool(live, native_selection_tool(text, evidence=evidence))
        assert not result['accepted']
    asyncio.run(run())
    assert not chosen


def test_acknowledgement_of_fast_choice_rejects_different_bean_and_fake_evidence():
    text = '你好，麦麦，我想喝杏子红茶这只豆子。'
    live, chosen = semantic_live()
    async def run():
        await accepted_semantic_input(live, text)
        for changes in ({'bean_id': 'brazil_daterra_honey_yellow_catuai'}, {'evidence': '给我冲杏子红茶'}):
            result = await rtc_omni.choose_from_tool(live, native_selection_tool(text, **changes))
            assert not result['accepted']
    asyncio.run(run())
    assert chosen == ['ethiopia_bensa_natural_74158']
