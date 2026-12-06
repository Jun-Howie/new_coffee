"""Finish confirmation must not consume a resumed pour."""
import pytest

from coffee_helper.domain import Coach, Phase


@pytest.mark.parametrize('pending,started', [(True,None),(False,12),(True,12)])
def test_resumed_water_hides_finish_and_rejects_click_without_mutation(pending,started):
    coach=Coach()
    coach.phase=Phase.DRAIN
    coach.pour_count=coach.recipe.pours
    coach.timed_completion=True
    coach.resume_pending=pending
    coach.pour_started=started
    assert coach.snapshot()['timed_finish_hint'] is False
    before=(coach.clock,len(coach.events),coach.phase)
    with pytest.raises(ValueError,match='water handling'):
        coach.manual('finish',20)
    assert (coach.clock,len(coach.events),coach.phase)==before


def test_stopped_drawdown_can_be_confirmed_after_hint():
    coach=Coach()
    coach.phase=Phase.DRAIN
    coach.pour_count=coach.recipe.pours
    coach.timed_completion=True
    assert coach.snapshot()['timed_finish_hint'] is True
    coach.manual('finish',20)
    assert coach.phase is Phase.DONE


def test_explicit_uncertain_finish_confirmation_remains_available():
    coach=Coach()
    coach.phase=Phase.CONFIRM
    coach.manual('finish',20)
    assert coach.phase is Phase.DONE
