"""Synthetic operation replay checks the authoritative recipe's state path.

This is an operation-time fixture, not a measurement of a person or vision model.
"""
import json
from pathlib import Path
from types import SimpleNamespace

from coffee_helper import rtc_omni, spoken_confirmation
from coffee_helper.domain import Coach, Observation, Phase, Recipe


def observe(coach, t, apparatus='grounds', flow='no', **facts):
    coach.observe(Observation(t, visible='clear', apparatus=apparatus,
                              flow=flow, **facts))


def test_three_pour_default_completes_with_explicit_preparation_and_finish_evidence():
    coach = Coach()
    # The authoritative recipe remains three pours if the user entered with paper in place.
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
    assert coach.phase is Phase.NEXT and coach.pour_count == 2
    for t in range(136, 150, 2):
        observe(coach, t, flow='yes', bed='wet')
    for t in (150, 151, 152):
        observe(coach, t, bed='wet')
    assert coach.phase is Phase.DRAIN and coach.pour_count == 3
    coach.tick(180)
    assert coach.phase is Phase.DRAIN  # elapsed time cannot assert physical completion
    for t in (181, 183):
        observe(coach, t, bed='drained', finish='lifted', assembly='off')
    assert coach.phase is Phase.DONE
    assert coach.clock + 20 < 300  # includes a synthetic 20-second bean-selection budget


def test_default_ui_matches_authoritative_recipe_and_preview_has_no_assumed_bean():
    preset = json.loads((Path(__file__).parents[1] / 'src/coffee_helper/static/brew-guide.json').read_text())
    assert preset['recipe']['pours'] == Recipe().pours == 3
    assert preset['recipe']['bloomSeconds'] == Recipe().bloom_seconds == 20
    assert '肯尼亚' not in json.dumps(preset, ensure_ascii=False)

    coach = Coach()
    coach.phase = Phase.GROUNDS
    live = SimpleNamespace(coach=coach, choosing_bean=False, selected_bean=None, epoch=1,
                           omni_stage=True, rtc_observation=SimpleNamespace(read=lambda _: {}))
    assert preset['recipe']['grams'] == coach.snapshot()['dose_grams'] == rtc_omni.state(live)['dose_grams'] == 15
    assert '15克' in spoken_confirmation.next_instruction(coach)
    session = rtc_omni.configuration(live)['session']
    assert '15克咖啡粉' in session['system_prompt']
    brew = next(workflow for workflow in session['workflows'] if workflow['id'] == 'coffee-live-guide')
    assert '15克咖啡粉' in brew['flow']['nodes']['grounds']['task_messages'][0]['content']
    assert '15克咖啡粉' in rtc_omni.brew_instruction(live)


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
