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


def test_stage_background_deadlines_fire_once_without_camera_or_browser_ticks():
    import asyncio
    from types import SimpleNamespace
    from coffee_helper.server import Live

    async def run():
        coach = Coach()
        live = SimpleNamespace(coach=coach, active=True, epoch=1, audio_tasks=set())
        published = []
        async def publish():
            published.append(coach.phase)
            Live.schedule_stage_timer(live, coach.snapshot())
        live.publish = publish
        for phase in (Phase.WAIT, Phase.DRAIN):
            coach.phase = phase
            coach.pour_count = 1 if phase == Phase.WAIT else coach.recipe.pours
            if phase == Phase.WAIT:
                coach.deadline = coach.clock + .01
            else:
                coach.drain_deadline = coach.clock + .01
            Live.schedule_stage_timer(live, coach.snapshot())
            pending = live._stage_timer_task
            Live.schedule_stage_timer(live, coach.snapshot())
            assert pending is live._stage_timer_task
            await asyncio.wait_for(pending, 1)
        assert published == [Phase.NEXT, Phase.DRAIN]
        assert coach.timed_completion
        assert [e.key for e in coach.events if 'timer_deadline' in e.payload] == ['ready', 'done_timer']

    asyncio.run(run())
