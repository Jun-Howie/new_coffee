"""Bloom time follows accepted source evidence, including delayed confirmation."""
import pytest

from coffee_helper.domain import Coach, Observation, Phase, Recipe


def first_pour(recipe=None):
    coach = Coach(recipe)
    coach.manual('prepared', 0)
    coach.manual('paper_checked', 0)
    for t in (1, 2):
        coach.observe(Observation(t, visible='clear', apparatus='grounds', flow='yes'))
    return coach


def no_flow(t):
    return Observation(t, visible='clear', apparatus='grounds', flow='no')


def test_delayed_confirmation_credits_elapsed_bloom_time():
    coach = first_pour()
    coach.observe(no_flow(10), available_at=14)
    coach.observe(no_flow(12), available_at=16)
    assert coach.recipe.bloom_seconds == 20
    assert coach.deadline == 30
    assert coach.phase == Phase.WAIT
    assert coach.snapshot()['remaining'] == 14
    assert coach.snapshot()['bloom_seconds'] == 20


@pytest.mark.parametrize('seconds', (0, 2, 20))
def test_late_confirmation_immediately_settles_elapsed_bloom(seconds):
    coach = first_pour(Recipe(bloom_seconds=seconds))
    coach.observe(no_flow(10), available_at=11)
    before = len(coach.events)
    coach.observe(no_flow(12), available_at=31)
    events = coach.events[before:]
    assert coach.phase == Phase.NEXT
    assert coach.deadline == 10 + seconds
    assert not any(e.kind == 'speech' and e.key == 'bloom' for e in events)
    assert sum(e.kind == 'speech' and e.key == 'ready' for e in events) == 1
    coach.tick(32)
    assert sum(e.kind == 'speech' and e.key == 'ready' for e in coach.events) == 1


def test_explicit_thirty_second_recipe_is_preserved():
    coach = first_pour(Recipe(bloom_seconds=30))
    coach.observe(no_flow(10), available_at=14)
    coach.observe(no_flow(12), available_at=16)
    assert coach.deadline == 40 and coach.snapshot()['remaining'] == 24


def test_occluded_pour_still_requires_confirmation():
    coach = first_pour()
    coach.observe(Observation(12, visible='occluded', flow='unknown'))
    coach.observe(no_flow(13))
    coach.observe(no_flow(15))
    assert coach.phase == Phase.CONFIRM
    assert coach.deadline is None


def test_zero_duration_manual_confirmation_has_no_stale_wait_prompt():
    coach = Coach(Recipe(bloom_seconds=0))
    coach.manual('prepared', 0)
    coach.manual('paper_checked', 0)
    coach.manual('first_done', 10)
    assert coach.phase == Phase.NEXT
    assert not any(e.kind == 'speech' and e.key == 'bloom' for e in coach.events)
