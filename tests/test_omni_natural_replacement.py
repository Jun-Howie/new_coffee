import asyncio

import pytest

from coffee_helper import rtc_omni
from coffee_helper.beans import BEANS
from test_omni_bean_replacement import session


@pytest.mark.parametrize('text,target', [
    ('嗯，算了，我想换水洗埃塞这只。', BEANS[0]['id']),
    ('麦麦，我要换回杏子红茶。', BEANS[1]['id']),
    ('那我们改喝蜜处理巴西吧。', BEANS[2]['id']),
    ('我改日晒埃塞吧。', BEANS[1]['id']),
])
def test_natural_current_change_target(text, target):
    assert rtc_omni.replacement_command(text) == target


@pytest.mark.parametrize('text', [
    '嗯，算了，我不想换水洗埃塞这只。', '我想换水洗埃塞吗？', '我想换水洗还是日晒埃塞。',
    '他说我想换水洗埃塞。', '如果我想换水洗埃塞呢？', '朗读我想换水洗埃塞这句话。',
    '我想换水洗埃塞，不换了。', '水洗埃塞这只换得怎么样？',
])
def test_change_mentions_are_not_orders(text):
    assert rtc_omni.replacement_command(text) is None


def tool(text, evidence, target):
    return {'type':'response.tool.call','epoch':1,'configuration_revision':1,'input_revision':7,
            'arguments':{'bean_id':target,'transcript':text,'evidence':evidence}}


def test_native_tool_replacement_is_scoped_idempotent_and_wrong_target_rejected(monkeypatch):
    from coffee_helper import server
    obj = session()
    monkeypatch.setattr(rtc_omni.rtc_relay,'audit_voice_utterance',lambda *args:None)
    obj.replace_bean = lambda identifier, **kwargs: server.Live.replace_bean(obj, identifier, **kwargs)
    text = '嗯，算了，我想换水洗埃塞这只。'
    obj._omni_latest_input = {'text':text,'key':(1,1,7),'epoch':1,'turn':'native-switch',
                             'version':None,'connection':None}
    event = tool(text,'我想换水洗埃塞这只',BEANS[0]['id'])
    async def run():
        await rtc_omni.committed(obj, {'type':'input_audio_transcription.committed','item_id':'7',
            'source_identity':{'epoch':1,'configuration_revision':1,'input_revision':7},
            'record':{'current':{'text':text,'rejected':False}}})
        result = await rtc_omni.choose_from_tool(obj,event)
        assert result['accepted'] and result['reason']=='replaced'
        repeat = await rtc_omni.choose_from_tool(obj,event)
        assert repeat == result and obj.bean_selection_revision == 1
        assert not (await rtc_omni.choose_from_tool(obj,
            tool(text,'我想换水洗埃塞这只',BEANS[2]['id'])))['accepted']
    asyncio.run(run())


@pytest.mark.parametrize('text,allowed', [
    ('已经帮你换成水洗埃塞这只啦。', False),
    ('好嘞，换水洗埃塞俄比亚。', False),
    ('已经把日晒埃塞换成水洗埃塞了。', False),
    ('好，那就换回杏子红茶。', True),
    ('你想换成水洗埃塞吗？', True),
    ('如果换成水洗埃塞，风味会更明亮。', True),
    ('还没换成水洗埃塞，需要先确认。', True),
])
def test_only_authoritative_current_bean_can_be_claimed_as_switched(text, allowed):
    obj = session()
    gate = rtc_omni.GuidanceGate()
    event = {'type':'response.utterance','epoch':1,'configuration_revision':1,'input_revision':7,
             'response_id':'native-response','text':text}
    assert gate.allow(obj,event) == allowed


def test_exact_live_sentence_and_reverse_commit_once_each(monkeypatch):
    from coffee_helper import server
    monkeypatch.setattr(rtc_omni.rtc_relay,'audit_voice_utterance',lambda *args:None)
    obj = session()
    obj.replace_bean = lambda identifier, **kwargs: server.Live.replace_bean(obj, identifier, **kwargs)
    def user(text, revision):
        return {'type':'input_audio_transcription.committed','item_id':str(revision),
                'source_identity':{'epoch':1,'configuration_revision':1,'input_revision':revision},
                'record':{'current':{'text':text,'rejected':False}}}
    async def run():
        first = user('嗯，算了，我想换水洗埃塞这只。', 7)
        await rtc_omni.committed(obj,first)
        await rtc_omni.committed(obj,first)
        assert obj.selected_bean == BEANS[0] and obj.bean_selection_revision == 1
        await rtc_omni.committed(obj,user('我想换回杏子红茶。', 8))
        assert obj.selected_bean == BEANS[1] and obj.bean_selection_revision == 2
    asyncio.run(run())


@pytest.mark.parametrize('text', ['换日晒埃塞产的杯子。', '我想换水洗埃塞这支的研磨度。', '换杏子红茶的包装。'])
def test_replacement_requires_complete_bean_noun_phrase(text):
    assert rtc_omni.replacement_command(text) is None


@pytest.mark.parametrize('text', ['换成水洗埃塞俄比亚。', '换柑橘绿茶。', '换成邦比处理站这只豆子。'])
def test_full_menu_names_and_ordinary_classifiers_remain_supported(text):
    assert rtc_omni.replacement_command(text) == BEANS[0]['id']
