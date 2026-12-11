import asyncio
from types import SimpleNamespace

import pytest

from coffee_helper import rtc_omni, server
from coffee_helper.beans import BEANS
from coffee_helper.domain import Coach, Phase, Recipe


@pytest.mark.parametrize('text', ['嗯，要不我们换成水洗埃塞这只吧。', '麦麦，换成柑橘绿茶吧。', '我改喝杏子红茶。'])
def test_explicit_current_change(text):
    assert rtc_omni.replacement_command(text)


@pytest.mark.parametrize('text', ['要不换成水洗和日晒埃塞吧。', '不要换成水洗埃塞。', '如果换成水洗埃塞呢？', '他说换成水洗埃塞。', '换成水洗埃塞好喝吗？', '我想喝杏子红茶。'])
def test_mentions_do_not_replace(text):
    assert rtc_omni.replacement_command(text) is None


def session():
    obj = SimpleNamespace(active=True, experience=True, choosing_bean=False, epoch=1,
        bean_selection_lock=asyncio.Lock(), bean_selection_turns={}, selected_bean=BEANS[1],
        bean_proposal=None, bean_selected_source='voice', coach=Coach(Recipe()),
        log=lambda *a, **k: None, log_voice_session=lambda *a, **k: None)
    async def publish():
        pass
    obj.publish = publish
    obj.bean_change_allowed = lambda: server.Live.bean_change_allowed(obj)
    return obj


def test_replacement_preserves_workflow_and_is_idempotent():
    obj = session()
    obj.coach.clock = 21
    obj.coach.phase_since = 4
    obj.coach.phase = Phase.PAPER
    old_coach = obj.coach
    async def run():
        assert await server.Live.replace_bean(obj, BEANS[0]['id'], epoch=1, turn='swap')
        assert await server.Live.replace_bean(obj, BEANS[0]['id'], epoch=1, turn='swap')
    asyncio.run(run())
    assert obj.selected_bean == BEANS[0]
    assert obj.coach is old_coach and obj.coach.clock == 21 and obj.coach.phase_since == 4
    assert obj.coach.phase == Phase.PAPER and obj.epoch == 1
    assert obj.bean_selection_revision == 1


@pytest.mark.parametrize('phase,grounds', [(Phase.FIRST, False), (Phase.WAIT, False), (Phase.GROUNDS, True)])
def test_added_grounds_and_later_phases_reject_change(phase, grounds):
    obj = session()
    obj.coach.phase = phase
    if grounds:
        obj.coach.observed_steps['grounds'] = 'spoken'
    assert not asyncio.run(server.Live.replace_bean(obj, BEANS[0]['id'], epoch=1, turn='swap'))
    assert obj.selected_bean == BEANS[1]


def test_current_native_change_commits_and_tool_mirrors_authority(monkeypatch):
    monkeypatch.setattr(rtc_omni.rtc_relay, 'audit_voice_utterance', lambda *args: None)
    obj = session()
    obj.id = 'replacement-fixture'
    obj.username = 'fixture'
    obj.voice_transport = 'rtc'
    obj.rtc_observation = SimpleNamespace(read=lambda _: {'workflow': {}})
    obj.replace_bean = lambda identifier, **kwargs: server.Live.replace_bean(obj, identifier, **kwargs)
    obj.log_voice_session = lambda *args, **kwargs: None
    text = '嗯，要不我们换成水洗埃塞这只吧。'
    native = {'type': 'input_audio_transcription.committed', 'item_id': 'swap-1',
              'source_identity': {'epoch': 1, 'configuration_revision': 1, 'input_revision': 7},
              'record': {'current': {'text': text, 'rejected': False}}}
    event = {'type': 'response.tool.call', 'epoch': 1, 'configuration_revision': 1, 'input_revision': 7,
             'arguments': {'bean_id': BEANS[0]['id'], 'transcript': text, 'evidence': '换成水洗埃塞这只'}}
    async def run():
        await rtc_omni.committed(obj, native)
        assert obj.selected_bean == BEANS[0]
        result = await rtc_omni.choose_from_tool(obj, event)
        assert result['accepted'] and result['reason'] == 'replaced'
    asyncio.run(run())


def test_original_initial_order_with_demonstrative_is_fast():
    raw = '你好，麦麦，我今天想喝杏子红茶这支豆子。'
    normalized = rtc_omni.selection_command(raw)
    assert rtc_omni.bean_dialogue.interpret(normalized)[0] == 'ethiopia_bensa_natural_74158'


def test_original_change_then_elliptical_confirmation_uses_heard_setup(monkeypatch):
    from coffee_helper import omni_preparation
    monkeypatch.setattr(rtc_omni.rtc_relay, 'audit_voice_utterance', lambda *args: None)
    obj, connection = session(), object()
    obj._omni_user_sequence = 1
    obj.resume_needs_confirmation = False
    obj.replace_bean = lambda identifier, **kwargs: server.Live.replace_bean(obj, identifier, **kwargs)
    instruction = {'type':'response.utterance','utterance_id':'setup','response_id':'old',
                   'text':'请把滤杯放稳在分享壶上，放好后告诉我滤杯放好了。'}
    omni_preparation.observe(obj, instruction, connection)
    omni_preparation.observe(obj, {**instruction,'type':'playback.completed'}, connection)
    def user(text, revision):
        return {'type':'input_audio_transcription.committed','item_id':str(revision),
                'source_identity':{'epoch':1,'configuration_revision':1,'input_revision':revision},
                'record':{'current':{'text':text,'rejected':False}}}
    async def run():
        await rtc_omni.committed(obj, user('嗯，要不我们换成水洗埃塞这只吧。', 7), connection=connection)
        assert obj.selected_bean == BEANS[0]
        assert obj.coach.phase == Phase.ACQUIRE
        await rtc_omni.committed(obj, user('放好了，你看一下呢。', 8), connection=connection)
        assert obj.coach.phase == Phase.PAPER
        await rtc_omni.committed(obj, user('麦麦，滤纸也放好了。', 9), connection=connection)
        assert obj.coach.phase == Phase.RINSE
    asyncio.run(run())


def test_page_receive_replacement_is_reachable_and_revision_is_atomic():
    import json
    obj = session()
    obj.preview_only = False
    obj.omni_voice = True
    obj.replace_bean = lambda identifier, **kwargs: server.Live.replace_bean(obj, identifier, **kwargs)
    def click(identifier, request, revision=None):
        value = {'type':'choose_bean','bean_id':identifier,'request_id':request}
        if revision is not None:
            value['expected_revision'] = revision
        return {'text':json.dumps(value)}
    async def run():
        await server.Live.receive(obj, click(BEANS[0]['id'], 'first', 0))
        assert obj.selected_bean == BEANS[0] and obj.bean_selected_source == 'page'
        await server.Live.receive(obj, click(BEANS[2]['id'], 'late', 0))
        assert obj.selected_bean == BEANS[0]
        await server.Live.receive(obj, click(BEANS[1]['id'], 'delayed-initial'))
        assert obj.selected_bean == BEANS[0]
        results = await asyncio.gather(*[
            server.Live.replace_bean(obj, bean['id'], epoch=1, turn='race-'+bean['id'],
                                     source='page', expected_revision=1)
            for bean in (BEANS[1], BEANS[2])])
        assert sum(results) == 1 and obj.bean_selection_revision == 2
    asyncio.run(run())


@pytest.mark.parametrize('flag,value', [('powder_added',True),('pour_count',1),('pour_started',2)])
def test_actual_workflow_flags_block_prep_change(flag, value):
    obj = session()
    setattr(obj.coach, flag, value)
    assert not obj.bean_change_allowed()


def test_preselected_omni_can_change_but_legacy_nonexperience_cannot():
    obj = session()
    obj.experience = False
    obj.omni_voice = True
    assert obj.bean_change_allowed()
    obj.omni_voice = False
    assert not obj.bean_change_allowed()


@pytest.mark.parametrize('text', ['换成水洗埃塞还是别换了', '换成水洗埃塞好不好喝', '换成水洗埃塞吗？'])
def test_ambiguous_change_is_not_committed(text):
    assert rtc_omni.replacement_command(text) is None
