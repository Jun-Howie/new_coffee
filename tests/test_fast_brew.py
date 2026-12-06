"""Synthetic operation replay checks the shorter default recipe's state path.

This is an operation-time fixture, not a measurement of a person or vision model.
"""
import json
from pathlib import Path

from coffee_helper.domain import Coach, Observation, Phase, Recipe
from coffee_helper.rtc_sop import next_action


def observe(coach, t, apparatus='grounds', flow='no', **facts):
    coach.observe(Observation(t, visible='clear', apparatus=apparatus,
                              flow=flow, **facts))


def test_two_pour_default_completes_with_explicit_preparation_and_finish_evidence():
    coach = Coach()
    # Ready implements two pours even if the user entered with paper in place.
    for t in (1, 2):
        observe(coach, t, apparatus='paper', paper_wet='no')
    assert coach.phase is Phase.RINSE
    for t in (20, 21):
        observe(coach, t, apparatus='paper', flow='yes')
    for t in (24, 26):
        observe(coach, t, apparatus='paper', paper_wetness='mostly_wet', paper_fit='conforming')
    assert coach.phase is Phase.GROUNDS
    # Actual test input says the user moved the vessel; no timer supplies this.
    observe(coach, 35, apparatus='paper', rinse_disposal='emptying')
    observe(coach, 37, apparatus='paper', rinse_disposal='returned_empty',
            carafe_liquid='empty', assembly='on')
    for t in (48, 49):
        observe(coach, t, bed='dry')
    assert coach.phase is Phase.FIRST
    for t in range(55, 70, 2):
        observe(coach, t, flow='yes', bed='wet')
    for t in (70, 71, 72):
        observe(coach, t, bed='wet')
    assert coach.phase is Phase.WAIT and coach.deadline == 90
    for t in range(74, 91, 2):
        observe(coach, t, bed='wet')
    assert coach.phase is Phase.NEXT
    for t in range(95, 132, 2):
        observe(coach, t, flow='yes', bed='wet')
    for t in (132, 133, 134):
        observe(coach, t, bed='wet')
    assert coach.phase is Phase.DRAIN and coach.pour_count == 2
    coach.tick(180)
    assert coach.phase is Phase.DRAIN  # elapsed time cannot assert physical completion
    for t in (181, 183):
        observe(coach, t, bed='drained', finish='lifted', assembly='off')
    assert coach.phase is Phase.DONE
    assert coach.clock + 20 < 300  # includes a synthetic 20-second bean-selection budget


def test_default_ui_matches_two_pour_recipe_and_preview_has_no_assumed_bean():
    preset = json.loads((Path(__file__).parents[1] / 'src/coffee_helper/static/brew-guide.json').read_text())
    assert preset['recipe']['pours'] == Recipe().pours == 2
    assert preset['recipe']['bloomSeconds'] == Recipe().bloom_seconds == 20
    assert '肯尼亚' not in json.dumps(preset, ensure_ascii=False)


def test_next_action_marks_only_actual_last_round():
    workflow = {'phase':'next_pour', 'pending_actions':[], 'pours':1, 'recipe':{'pours':2}}
    assert '最后一轮' in next_action(workflow, {}, True)['instruction']
    workflow['recipe']['pours'] = 3
    assert '最后一轮' not in next_action(workflow, {}, True)['instruction']


def test_manual_grounds_confirmation_keeps_user_provenance_and_no_timer():
    coach = Coach()
    coach.phase = Phase.GROUNDS
    coach.phase_since = 10
    coach.clock = coach.last_visible = 12
    coach.history = [Observation(12, visible='clear', flow='no')]
    assert coach.snapshot()['can_confirm_grounds'] is True
    coach.manual('grounds_added', 12)
    assert coach.phase is Phase.FIRST
    assert coach.observed_steps['grounds'] == 'user_reported'
    assert coach.pour_count == 0 and coach.deadline is None
    event = next(e for e in coach.events if e.kind == 'user_report')
    assert event.payload['source'] == 'manual' and event.payload['turn_id'] is None
    assert coach.snapshot()['can_confirm_grounds'] is False


def test_manual_grounds_confirmation_rejects_wrong_phase_and_water():
    import pytest
    for phase, flow in [(Phase.RINSE, 'no'), (Phase.GROUNDS, 'yes')]:
        coach = Coach()
        coach.phase = phase
        coach.clock = coach.last_visible = 12
        coach.history = [Observation(12, visible='clear', flow=flow)]
        before = repr(vars(coach))
        with pytest.raises(ValueError):
            coach.manual('grounds_added', 12)
        assert repr(vars(coach)) == before
        assert coach.snapshot()['can_confirm_grounds'] is False
