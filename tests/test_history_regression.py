"""CPU replay of retained visual observations at three real workflow failure points.

These tests verify state and guidance from captured evidence. User speech is an
explicit simulated report; the tests do not run ASR, visual inference or audio.
"""
import json
from pathlib import Path

import pytest

from coffee_helper.domain import Coach, Observation, Phase, Recipe
from coffee_helper.rtc_sop import next_action
from coffee_helper.spoken_confirmation import next_instruction, report

FIXTURE = json.loads((Path(__file__).parent / 'fixtures/coffee_history.json').read_text())


def replay(coach, case):
    for row in FIXTURE[case]:
        observation = Observation(**row)
        coach.observe(observation, observation.t + observation.latency)


def workflow(coach):
    return {**coach.snapshot(), 'recipe': {'pours': coach.recipe.pours,
                                         'grounds_grams': 20}}


def test_recorded_partial_paper_keeps_quality_confirmation_and_focused_guidance():
    coach = Coach()
    coach.started = coach.initialized = True
    coach.phase = Phase.RINSE
    coach.clock = coach.last_observed = 32
    coach.rinse_water_seen = True
    coach.pending_actions.add('paper_checked')

    replay(coach, 'preparation')

    assert any(row['paper_wetness'] == 'partial' for row in FIXTURE['preparation'])
    assert 'paper_checked' in coach.pending_actions
    assert not coach.quality_confirmed
    assert coach.phase in (Phase.RINSE, Phase.DISCARD)
    assert coach.pour_count == 0 and coach.deadline is None
    cue = next_action(workflow(coach), vars(coach.history[-1]), True)
    assert cue['key'] == 'check_paper'
    assert '滤纸' in cue['instruction']
    assert not any(event.kind == 'phase' and event.key == 'first_pour'
                   for event in coach.events)


def test_recorded_missing_grounds_waits_until_explicit_user_report():
    coach = Coach()
    coach.started = coach.initialized = True
    coach.phase = Phase.GROUNDS
    coach.clock = coach.last_observed = 61
    coach.quality_confirmed = coach.disposal_confirmed = True

    replay(coach, 'grounds')

    assert coach.phase is Phase.GROUNDS and not coach.powder_added
    assert coach.pour_count == 0 and coach.deadline is None
    request = report('咖啡粉已经加好了。')
    assert request == ('grounds_added', None)
    assert coach.confirm_spoken(request[0], turn_id='recorded-window-user-confirm')
    assert coach.phase is Phase.FIRST
    assert coach.observed_steps['grounds'] == 'user_confirmed'
    assert coach.pour_count == 0 and coach.deadline is None
    assert coach.voice_confirmation['source'] == 'user'
    assert '第一轮' in next_instruction(coach)
    events = [e for e in coach.events if e.kind == 'user_report']
    assert len(events) == 1 and events[0].payload['source'] == 'voice'
    assert not coach.confirm_spoken(request[0], turn_id='recorded-window-user-confirm')
    assert len([e for e in coach.events if e.kind == 'user_report']) == 1


def test_recorded_removed_dripper_completes_with_independent_scene_confirmation():
    coach = Coach(Recipe(pours=3, bloom_seconds=30))
    coach.started = coach.initialized = True
    coach.phase = Phase.DRAIN
    coach.phase_since = 334.506
    coach.clock = coach.last_observed = 380
    coach.pour_count = 3
    coach.pour_end = 332.8
    coach.drain_deadline = 362.8
    coach.powder_added = True

    # The first independent lift alone is insufficient to claim completion.
    rows = FIXTURE['removal']
    for row in rows:
        observation = Observation(**row)
        coach.observe(observation, observation.t + observation.latency)
        if row['t'] < 392:
            assert coach.phase is Phase.DRAIN
        if coach.phase is Phase.DONE:
            break
    assert coach.phase is Phase.DONE
    assert coach.clock == pytest.approx(392.981, abs=.02)
    cue = next_action(workflow(coach), vars(coach.history[-1]), True)
    assert cue['key'] == 'serve'
    assert '移开滤杯' in cue['instruction']
    assert not coach.snapshot()['timer']
    assert 'done_timer' not in coach.snapshot()['valid_reminders']
    completed = [e for e in coach.events if e.kind == 'phase' and e.key == 'done']
    assert len(completed) == 1
