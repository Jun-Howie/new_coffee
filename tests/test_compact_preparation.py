"""Combined preparation stays explicit, atomic and subordinate to clear evidence."""
from copy import deepcopy

import pytest

from coffee_helper.domain import Coach, Phase
from coffee_helper.spoken_confirmation import report


FULL = '滤纸已经润湿贴好了，润纸水倒掉了，滤杯放回去了。'


def snapshot(coach):
    return deepcopy(coach.snapshot()), deepcopy(coach.events), set(coach.spoken_turns)


@pytest.mark.parametrize('text', [
    FULL,
    '滤纸已经润湿，贴好了。润纸水倒掉了，滤杯放回去了。',
    '滤纸已经润湿。贴好了；润纸水倒掉了；滤杯放回去了。',
    '我已经把滤纸润湿并贴好了，然后润纸水已经倒掉了，并且滤杯已经放回壶口了。',
    '滤纸润湿并贴好了；润纸水倒干净了；滤杯放回分享壶了。',
])
def test_complete_report_is_one_action(text):
    assert report(text) == ('prep_ready', None)


@pytest.mark.parametrize('text', [
    '滤纸润湿贴好了，润纸水还没倒掉，滤杯放回去了。',
    '滤纸已经润湿，贴好了吗？润纸水倒掉了，滤杯放回去了。',
    '滤纸已经润湿，没贴好。润纸水倒掉了，滤杯放回去了。',
    '滤纸已经润湿，等会贴好。润纸水倒掉了，滤杯放回去了。',
    '滤纸已经润湿，贴好了。润纸水倒掉了。',
    '滤纸已经润湿，看一下，贴好了。润纸水倒掉了，滤杯放回去了。',
    '滤纸润湿贴好了，润纸水倒掉了，滤杯放回去了吗？',
    '滤纸润湿贴好了，润纸水倒掉了。',
    '滤纸放好了，润纸水倒掉了，滤杯放回去了。',
    '准备润湿贴好滤纸，倒掉润纸水，放回滤杯。',
    '滤纸润湿贴好了，润纸水倒掉了，滤杯放回去了，接着加粉吧。',
])
def test_incomplete_or_uncertain_compound_is_not_bulk_confirmation(text):
    assert report(text) is None


@pytest.mark.parametrize('phase', [Phase.RINSE, Phase.DISCARD])
def test_preparation_atomically_reaches_grounds_without_camera(phase):
    coach = Coach()
    coach.phase = phase
    coach.transport_stale = True
    coach.pending_actions.add('paper_checked')
    assert coach.confirm_spoken('prep_ready', turn_id='one')
    assert coach.phase == Phase.GROUNDS
    assert coach.quality_confirmed and coach.disposal_confirmed and coach.dripper_returned
    assert 'paper_checked' not in coach.pending_actions
    assert coach.pour_count == 0 and coach.deadline is None
    assert coach.history == []
    assert coach.voice_confirmation['action'] == 'prep_ready'
    assert len([event for event in coach.events if event.kind == 'user_report']) == 1
    after = snapshot(coach)
    assert not coach.confirm_spoken('prep_ready', turn_id='one')
    assert snapshot(coach) == after


@pytest.mark.parametrize('facts', [
    {'paper_fit': 'collapsed'}, {'paper_wetness': 'dry'},
    {'carafe_liquid': 'present'}, {'assembly': 'off'},
    {'objects': {'paper': 'absent'}}, {'flow': 'yes'}, {'scene_issue': 'overflow'},
])
def test_any_reliable_conflict_prevents_all_partial_commits(facts):
    coach = Coach()
    coach.phase = Phase.RINSE
    coach.pending_actions.add('paper_checked')
    before = snapshot(coach)
    assert not coach.confirm_spoken('prep_ready', turn_id='conflict', evidence=facts)
    assert snapshot(coach) == before
    assert not coach.rinsed and not coach.disposal_confirmed and not coach.dripper_returned


def test_early_grounds_followup_only_clears_preparation():
    coach = Coach()
    coach.phase = Phase.RINSE
    coach.pending_actions.add('paper_checked')
    assert coach.confirm_spoken('grounds_added', turn_id='powder')
    assert coach.phase == Phase.FIRST and coach.voice_preparation_pending
    assert coach.confirm_spoken('prep_ready', turn_id='prep')
    assert coach.phase == Phase.FIRST and not coach.voice_preparation_pending
    assert coach.pour_count == 0 and coach.deadline is None


def test_single_disposal_stays_partial():
    assert report('润纸水已经倒掉了。') == ('rinse_discarded', None)
    coach = Coach()
    coach.phase = Phase.DISCARD
    assert coach.confirm_spoken('rinse_discarded', turn_id='partial')
    assert coach.phase == Phase.DISCARD
    assert coach.disposal_confirmed and not coach.dripper_returned


def test_strong_existing_sources_preserved_and_wrong_phase_rejected():
    coach = Coach()
    coach.phase = Phase.RINSE
    coach.observed_steps['paper_quality'] = 'visual'
    assert coach.confirm_spoken('prep_ready', turn_id='prep')
    assert coach.observed_steps['paper_quality'] == 'visual'
    coach.phase = Phase.POURING
    before = snapshot(coach)
    assert not coach.confirm_spoken('prep_ready', turn_id='late')
    assert snapshot(coach) == before


@pytest.mark.parametrize(('text', 'action'), [
    ('润纸水已经倒掉了，滤杯已经放回壶口了。', 'rinse_prepared'),
    ('润纸水倒掉了然后滤杯放回去了。', 'rinse_prepared'),
    ('滤纸已经润湿并且贴好了。', 'paper_rinsed'),
])
def test_existing_partial_preparation_phrases_remain_supported(text, action):
    assert report(text) == (action, None)
