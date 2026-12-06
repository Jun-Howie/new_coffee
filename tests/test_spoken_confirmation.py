"""Explicit user reports advance only their current authorized brew action."""
from copy import deepcopy

import pytest

from coffee_helper import rtc_omni
from coffee_helper.domain import Coach, Observation, Phase, Recipe
from coffee_helper.spoken_confirmation import report


def state(coach):
    result = deepcopy({k: v for k, v in vars(coach).items() if k != 'facts'})
    result['facts'] = coach.facts.snapshot()
    return result


def confirm(coach, action, **kwargs):
    return coach.confirm_spoken(action, turn_id=action, **kwargs)


def test_complete_reported_brew_works_without_camera():
    coach = Coach()
    coach.transport_stale = True
    assert confirm(coach, 'dripper_placed')
    assert confirm(coach, 'paper_placed')
    assert confirm(coach, 'paper_rinsed')
    assert coach.phase is Phase.DISCARD
    assert confirm(coach, 'rinse_discarded')
    assert coach.phase is Phase.DISCARD
    assert confirm(coach, 'dripper_returned')
    assert coach.phase is Phase.GROUNDS
    assert confirm(coach, 'grounds_added')
    assert coach.phase is Phase.FIRST and coach.pour_count == 0
    coach.tick(10)
    assert coach.confirm_spoken('pour_ended', turn_id='round1', round_number=1)
    assert coach.phase is Phase.WAIT and coach.deadline == 30
    coach.tick(30)
    assert coach.phase is Phase.NEXT
    coach.tick(40)
    assert coach.confirm_spoken('pour_ended', turn_id='round2', round_number=2)
    assert coach.phase is Phase.DRAIN and coach.drain_deadline == 70
    assert confirm(coach, 'brew_finished')
    assert coach.phase is Phase.DONE
    assert coach.history == [] and coach.last_observed == -1
    assert coach.snapshot()['voice_confirmation']['source'] == 'user'
    assert all(e.payload['source'] == 'voice' for e in coach.events if e.kind == 'user_report')


@pytest.mark.parametrize('action', ['grounds_added', 'paper_rinsed', 'brew_finished', 'surface_low', 'unknown'])
def test_wrong_phase_is_immutable(action):
    coach = Coach()
    before = state(coach)
    assert not confirm(coach, action)
    assert state(coach) == before


def test_current_conflict_rejects_but_stale_visual_does_not():
    coach = Coach()
    coach.phase = Phase.GROUNDS
    coach.transport_stale = True
    coach.history = [Observation(1, flow='yes', scene_issue='overflow')]
    before = state(coach)
    assert not confirm(coach, 'grounds_added', evidence={'flow': 'yes'})
    assert state(coach) == before
    assert confirm(coach, 'grounds_added')
    assert coach.observed_steps['grounds'] == 'user_confirmed'


def test_disposal_and_replacement_must_both_be_reported():
    coach = Coach()
    coach.phase = Phase.DISCARD
    coach.quality_confirmed = True
    assert confirm(coach, 'dripper_returned')
    assert coach.phase is Phase.DISCARD
    assert not coach.disposal_confirmed
    assert confirm(coach, 'rinse_discarded')
    assert coach.phase is Phase.GROUNDS


def test_rinse_prepared_cannot_skip_paper_quality():
    coach = Coach()
    coach.phase = Phase.DISCARD
    coach.pending_actions.add('paper_checked')
    assert confirm(coach, 'rinse_prepared')
    assert coach.phase is Phase.DISCARD
    assert confirm(coach, 'paper_rinsed')
    # A fresh complete preparation report can now confirm the boundary.
    assert coach.confirm_spoken('rinse_prepared',turn_id='prepared-again')
    assert coach.phase is Phase.GROUNDS


def test_round_and_duplicate_guards_keep_original_deadline():
    coach = Coach()
    coach.phase = Phase.FIRST
    coach.powder_added = True
    assert not coach.confirm_spoken('pour_ended', turn_id='bad', round_number=2)
    assert not coach.confirm_spoken('pour_ended', turn_id='missing')
    assert coach.confirm_spoken('pour_ended', turn_id='first', round_number=1)
    deadline=coach.deadline
    assert not coach.confirm_spoken('pour_ended', turn_id='first', round_number=1)
    assert not coach.confirm_spoken('pour_ended', turn_id='early', round_number=2)
    assert coach.deadline == deadline and coach.pour_count == 1


def test_completion_never_overrides_inflight_or_pending_water():
    coach = Coach()
    coach.phase = Phase.DRAIN
    coach.pour_count = coach.recipe.pours
    coach.resume_pending = True
    before=state(coach)
    assert not confirm(coach, 'brew_finished')
    assert state(coach)==before
    coach.resume_pending=False
    coach.pour_started=20
    assert not confirm(coach,'brew_finished')


def test_zero_bloom_and_middle_round_use_existing_timers():
    coach=Coach(Recipe(pours=3,bloom_seconds=0))
    coach.phase=Phase.FIRST
    coach.powder_added=True
    assert coach.confirm_spoken('pour_ended',turn_id='one',round_number=1)
    assert coach.phase is Phase.NEXT
    assert coach.confirm_spoken('pour_ended',turn_id='two',round_number=2)
    assert coach.phase is Phase.BETWEEN
    assert confirm(coach,'surface_low')
    assert coach.phase is Phase.NEXT


@pytest.mark.parametrize('phase', (Phase.RINSE, Phase.DISCARD))
def test_unclear_earlier_stage_accepts_grounds_but_keeps_preparation(phase):
    coach = Coach()
    coach.phase = phase
    coach.pending_actions.add('paper_checked')
    assert confirm(coach, 'grounds_added')
    assert coach.phase is Phase.FIRST and coach.voice_preparation_pending
    assert not coach.quality_confirmed and not coach.disposal_confirmed
    assert not coach.dripper_returned
    assert 'paper_checked' in coach.pending_actions
    assert not coach.confirm_spoken('pour_ended', turn_id='early', round_number=1)
    assert coach.confirm_spoken('paper_rinsed', turn_id='paper')
    assert coach.phase is Phase.FIRST and coach.voice_preparation_pending
    assert coach.confirm_spoken('rinse_prepared', turn_id='water')
    assert coach.phase is Phase.FIRST and not coach.voice_preparation_pending
    assert coach.confirm_spoken('pour_ended', turn_id='pour', round_number=1)
    assert coach.phase is Phase.WAIT


def test_clear_empty_paper_prevents_early_grounds_report():
    coach = Coach()
    coach.phase = Phase.RINSE
    before = state(coach)
    assert not confirm(coach, 'grounds_added', evidence={'grounds': 'absent'})
    assert state(coach) == before


def test_ordinary_grounds_stage_does_not_invent_new_preconditions():
    coach = Coach()
    coach.phase = Phase.GROUNDS
    assert confirm(coach, 'grounds_added')
    assert not coach.voice_preparation_pending
    assert coach.confirm_spoken('pour_ended', turn_id='pour', round_number=1)


@pytest.mark.parametrize('action,facts', [
    ('grounds_added', {'objects': {'grounds': 'absent'}}),
    ('paper_placed', {'objects': {'paper': 'absent'}}),
    ('paper_rinsed', {'paper_wetness': 'dry'}),
    ('paper_rinsed', {'paper_wetness': 'partial'}),
    ('paper_rinsed', {'paper_fit': 'collapsed'}),
    ('paper_rinsed', {'paper_fit': 'obvious_gap'}),
    ('dripper_placed', {'assembly': 'off'}),
    ('dripper_returned', {'assembly': 'off'}),
    ('rinse_prepared', {'carafe_liquid': 'present'}),
    ('rinse_discarded', {'carafe_liquid': 'present'}),
    ('surface_low', {'surface': 'pooled'}),
    ('brew_finished', {'surface': 'pooled'}),
])
def test_action_specific_visual_conflicts(action, facts):
    assert Coach().spoken_visual_conflict(action, facts)


def test_nested_grounds_present_is_not_contradicted_by_unfiltered_label():
    coach = Coach()
    coach.phase = Phase.GROUNDS
    assert not coach.spoken_visual_conflict('grounds_added', {
        'objects': {'grounds': 'present'}, 'apparatus': 'unfiltered'})
    assert confirm(coach, 'grounds_added', evidence={
        'objects': {'grounds': 'present'}, 'apparatus': 'unfiltered'})


def test_unrelated_reliable_facts_do_not_become_conflicts():
    assert not Coach().spoken_visual_conflict('grounds_added', {'carafe_liquid': 'present'})
    assert not Coach().spoken_visual_conflict('paper_placed', {'surface': 'pooled'})


def test_nested_contradiction_rejects_without_state_mutation():
    coach = Coach()
    coach.phase = Phase.RINSE
    before=state(coach)
    assert not confirm(coach, 'grounds_added', evidence={'objects': {'grounds': 'absent'}})
    assert state(coach) == before


@pytest.mark.parametrize('phase', ['paper', 'rinse'])
@pytest.mark.parametrize('text', ['我充好了，妹妹。', '我已经充好了', '充好了', '充完', '冲好了', '妹妹，我充好了。'])
def test_rinse_homophone_and_vocative_confirm_only_while_wetting(text, phase):
    assert report(text, phase) == ('paper_rinsed', None)
    assert rtc_omni.controlled_completion(text, phase) == ('paper_rinsed', None)


@pytest.mark.parametrize('phase', ['grounds', 'done', 'pouring', 'discard_rinse'])
def test_rinse_homophone_does_not_false_positive_after_wetting(phase):
    assert report('我充好了，妹妹。', phase) is None
    assert report('冲好了', phase) is None
    assert rtc_omni.controlled_completion('我充好了，妹妹。', phase) is None


def test_wet_homophone_does_not_need_a_phase():
    assert report('滤纸充湿了') == ('paper_rinsed', None)
    assert report('已经充湿了') == ('paper_rinsed', None)
    assert report('我充好了，妹妹。') is None


@pytest.mark.parametrize('text', [
    '我已经架好滤杯了，你教我下一步怎么做吧。',
    '我已经加好了，你教我下一步该怎么做吧。',
    '加好滤杯了，然后呢？',
    '架好滤杯了',
    '放好滤杯了',
    '滤杯架好了',
    '架好了',
    '加好了',
    '放好了',
    '放稳了',
    '架好啦',
    '咖啡大师小熊，架好滤杯了',
    '我已经架好滤杯了，咖啡大师小熊。',
    '架好滤杯了，然后呢，你教我下一步怎么做吧。',
])
def test_dripper_reports_survive_followups_and_verb_object_order(text):
    assert report(text, 'dripper') == ('dripper_placed', None)
    assert report(text, 'acquire') == ('dripper_placed', None)


@pytest.mark.parametrize('text', ['架好滤杯了', '放好滤杯了', '滤杯架好了', '加好滤杯了', '滤杯加好了'])
def test_named_dripper_is_not_grounds_even_without_phase(text):
    assert report(text) == ('dripper_placed', None)
    assert report(text, 'grounds') == ('dripper_placed', None)


@pytest.mark.parametrize('text', ['放好滤纸了', '放入滤纸了', '放进滤纸啦', '放好了滤纸'])
def test_paper_verb_object_order(text):
    assert report(text) == ('paper_placed', None)
    assert report(text, 'paper') == ('paper_placed', None)


@pytest.mark.parametrize('phase', ['grounds', 'pouring', 'done'])
def test_bare_added_is_not_dripper_after_that_step(phase):
    assert report('我已经加好了', phase) is None
    assert report('加好了', phase) is None
    assert report('放好了', phase) is None


@pytest.mark.parametrize('text', [
    '你教我下一步怎么做吧',
    '教我下一步怎么做',
    '你教我下一步该怎么做吧。',
    '下一步怎么做吧',
    '下一步该怎么弄？',
    '接下来该怎么操作吧？',
    '然后呢？',
])
def test_followup_without_a_completion_is_not_a_report(text):
    assert report(text, 'dripper') is None
    assert report(text) is None


def test_added_grounds_still_names_the_powder():
    assert report('我已经加好咖啡粉了', 'dripper') == ('grounds_added', None)
    assert report('加好滤杯了', 'grounds') != ('grounds_added', None)


def test_repeated_paper_report_keeps_visual_fact_provenance():
    coach=Coach()
    coach.phase=Phase.DISCARD
    coach.quality_confirmed=True
    coach.observed_steps.update(rinse='observed', paper_quality='visual')
    assert confirm(coach,'paper_rinsed')
    assert coach.observed_steps['rinse']=='observed'
    assert coach.observed_steps['paper_quality']=='visual'
