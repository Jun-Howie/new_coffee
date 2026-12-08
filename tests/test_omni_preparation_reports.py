from types import SimpleNamespace

import pytest

from coffee_helper import omni_preparation
from coffee_helper.domain import Coach, Phase, Recipe


def live():
    return SimpleNamespace(epoch=1, coach=Coach(Recipe()), _omni_user_sequence=1,
                           bean_selection_revision=0)


def instruction(obj, connection):
    omni_preparation.observe(obj, {'type': 'response.utterance', 'utterance_id': 'u',
        'response_id': 'r', 'text': '请把滤杯放稳在分享壶上，放好后告诉我滤杯放好了。'}, connection)


def completed(obj, connection):
    omni_preparation.observe(obj, {'type': 'playback.completed', 'utterance_id': 'u', 'response_id': 'r'}, connection)


def test_heard_instruction_binds_elliptical_report_and_next_step():
    obj, connection = live(), object()
    instruction(obj, connection)
    completed(obj, connection)
    obj._omni_user_sequence += 1
    parsed = omni_preparation.report(obj, '放好了，你看一下呢。', connection)
    assert parsed == ('dripper_placed', None)
    assert obj.coach.confirm_spoken(parsed[0], turn_id='one', evidence={})
    assert obj.coach.phase == Phase.PAPER
    omni_preparation.observe(obj, {'type': 'response.utterance','utterance_id':'p',
        'response_id':'r2','text':'接着放入滤纸并撑开，放好后告诉我滤纸放好了。'}, connection)
    omni_preparation.observe(obj, {'type':'playback.completed','utterance_id':'p','response_id':'r2'}, connection)
    obj._omni_user_sequence += 1
    parsed = omni_preparation.report(obj, '滤纸也放好了。', connection)
    assert parsed == ('paper_placed', None)
    assert obj.coach.confirm_spoken(parsed[0], turn_id='two', evidence={})
    assert obj.coach.phase == Phase.RINSE


@pytest.mark.parametrize('text', ['可以。', '放好了吗？', '还没放好。', '壶放好了。', '我说放好了这句话。'])
def test_unrelated_or_negative_inputs_consume_offer(text):
    obj, connection = live(), object()
    instruction(obj, connection)
    completed(obj, connection)
    obj._omni_user_sequence += 1
    assert omni_preparation.report(obj, text, connection) is None
    obj._omni_user_sequence += 1
    assert omni_preparation.report(obj, '放好了。', connection) is None


@pytest.mark.parametrize('invalid', ['generated', 'interrupted', 'socket', 'phase', 'revision', 'new_input'])
def test_only_fresh_delivered_instruction_in_same_context_authorizes(invalid):
    obj, connection = live(), object()
    instruction(obj, connection)
    if invalid != 'generated':
        completed(obj, connection)
    if invalid == 'interrupted':
        omni_preparation.observe(obj, {'type':'playback.clear','response_ids':['r']}, connection)
    if invalid == 'socket':
        connection = object()
    if invalid == 'phase':
        obj.coach.phase = Phase.RINSE
    if invalid == 'revision':
        obj.bean_selection_revision += 1
    obj._omni_user_sequence += 2 if invalid == 'new_input' else 1
    assert omni_preparation.report(obj, '放好了，你看一下呢。', connection) is None


def test_successful_bean_only_change_preserves_heard_setup_for_next_report():
    obj, connection = live(), object()
    instruction(obj, connection)
    completed(obj, connection)
    original_time = obj._omni_prep_offer['heard_at']
    obj._omni_user_sequence += 1
    previous = obj.bean_selection_revision
    obj.bean_selection_revision += 1
    omni_preparation.preserve_after_change(obj, connection, previous, True)
    assert obj._omni_prep_offer['heard_at'] == original_time
    obj._omni_user_sequence += 1
    assert omni_preparation.report(obj, '放好了，你看一下呢。', connection) == ('dripper_placed', None)


@pytest.mark.parametrize('failure', ['unheard', 'interrupted', 'negative', 'other_input', 'new_phase', 'socket', 'expired'])
def test_bean_change_cannot_resurrect_invalid_setup(failure, monkeypatch):
    obj, connection = live(), object()
    instruction(obj, connection)
    if failure != 'unheard':
        completed(obj, connection)
    if failure == 'interrupted':
        omni_preparation.observe(obj, {'type':'playback.clear','response_ids':['r']}, connection)
    if failure == 'negative':
        obj._omni_user_sequence += 1
        omni_preparation.report(obj, '还没放好。', connection)
    if failure == 'other_input':
        obj._omni_user_sequence += 1
        omni_preparation.report(obj, '加牛奶好喝吗？', connection)
    if failure == 'new_phase':
        obj.coach.phase = Phase.RINSE
    if failure == 'socket':
        connection = object()
    if failure == 'expired':
        obj._omni_prep_offer['heard_at'] -= 91
    obj._omni_user_sequence += 1
    previous = obj.bean_selection_revision
    obj.bean_selection_revision += 1
    omni_preparation.preserve_after_change(obj, connection, previous, True)
    obj._omni_user_sequence += 1
    assert omni_preparation.report(obj, '放好了，你看一下呢。', connection) is None


def paper_offer(obj, connection, text='接着放入滤纸并撑开，放好后告诉我滤纸放好了。'):
    obj.coach.phase = Phase.PAPER
    omni_preparation.observe(obj, {'type':'response.utterance','utterance_id':'paper',
        'response_id':'r-paper','text':text}, connection)
    omni_preparation.observe(obj, {'type':'playback.completed','utterance_id':'paper',
        'response_id':'r-paper'}, connection)


@pytest.mark.parametrize('text', ['绿植放好了。', '绿植也放好了。'])
def test_domain_homophone_only_after_heard_paper_request(text):
    obj, connection, logs = live(), object(), []
    obj.log_voice_session = lambda *a, **k: logs.append((a, k))
    paper_offer(obj, connection)
    obj._omni_user_sequence += 1
    assert omni_preparation.report(obj, text, connection) == ('paper_placed', None)
    assert logs[0][1]['transcript'] == text
    assert logs[0][1]['reason'] == 'heard_paper_request_homophone'


@pytest.mark.parametrize('text', ['桌上的绿植放好了。', '绿植也放好了吗？', '绿植没有放好。', '我不想放绿植。'])
def test_other_plant_statements_are_never_corrected(text):
    obj, connection = live(), object()
    paper_offer(obj, connection)
    obj._omni_user_sequence += 1
    assert omni_preparation.report(obj, text, connection) is None


@pytest.mark.parametrize('instruction', [
    '不要放入滤纸。', '如果放入滤纸就告诉我。',
    '把滤杯放稳在分享壶上，然后放入滤纸。',
    '放入滤纸，然后把滤杯放稳在分享壶上。',
])
def test_ambiguous_or_negated_instruction_cannot_authorize_homophone(instruction):
    obj, connection = live(), object()
    paper_offer(obj, connection, instruction)
    obj._omni_user_sequence += 1
    assert omni_preparation.report(obj, '绿植也放好了。', connection) is None


def test_equal_but_distinct_connection_marker_cannot_reuse_heard_offer():
    obj = live()
    first, second = {'token':'same'}, {'token':'same'}
    paper_offer(obj, first)
    obj._omni_user_sequence += 1
    assert omni_preparation.report(obj, '绿植也放好了。', second) is None


def test_next_question_after_report_binds_to_the_delivered_dripper_instruction():
    obj, connection = live(), object()
    text = '现在先把分享壶放稳，再把滤杯架在壶口，放好了跟我说一声。'
    omni_preparation.observe(obj, {'type': 'response.utterance', 'utterance_id': 'u',
                                   'response_id': 'r', 'text': text}, connection)
    completed(obj, connection)
    obj._omni_user_sequence += 1
    assert omni_preparation.report(obj, '我放好了，接下来呢？', connection) == ('dripper_placed', None)
    assert omni_preparation.report(obj, '我放好了，接下来呢？', connection) is None
