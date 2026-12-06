"""Full-scene finish evidence survives intervening close-up classifications."""
import json
from pathlib import Path

import pytest

from coffee_helper.domain import Coach, Observation, Phase, Recipe


def draining():
    coach = Coach(Recipe(pours=3))
    coach.started = coach.initialized = coach.powder_added = True
    coach.phase = Phase.DRAIN
    coach.phase_since = coach.pour_end = 334.065
    coach.pour_count = 3
    coach.drain_deadline = coach.pour_end + coach.recipe.drawdown_seconds
    return coach


def scene(t, assembly='off', **changes):
    values = dict(visible='clear', flow='no', finish='on',
                  objects={'carafe': 'present', 'dripper': 'absent' if assembly == 'off' else 'present'},
                  assembly=assembly, carafe_liquid='present', scene_issue='none',
                  timings={'scene_evidence_t': t, 'qwen_scene': .4})
    values.update(changes)
    return Observation(t, **values)


def test_actual_225_drawdown_with_crop_finish_on_reaches_done():
    rows = json.loads((Path(__file__).parent / 'fixtures/drawdown_225_20261204.json').read_text())
    coach = draining()
    for row in rows:
        coach.observe(Observation(**row))
        if row['t'] < 394.284:
            assert coach.phase is Phase.DRAIN
        else:
            assert coach.phase is Phase.DONE
    assert len([e for e in coach.events if e.kind == 'phase' and e.key == 'done']) == 1
    assert len([e for e in coach.events if e.kind == 'speech' and e.key == 'done']) == 1


def test_two_wide_checks_survive_crop_unknown_carafe_and_finish_on():
    coach = draining()
    for row in [scene(381, 'on'), scene(385),
                Observation(386, visible='clear', flow='no', finish='on',
                            objects={'carafe': 'unknown', 'dripper': 'present'}), scene(389)]:
        coach.observe(row)
    assert coach.phase is Phase.DONE


@pytest.mark.parametrize('barrier', ['occluded', 'absent', 'overflow', 'tipped', 'discontinuity',
                                    'flow', 'reassembled', 'whole_setup_gone', 'gap'])
def test_barrier_clears_removal_candidate(barrier):
    coach = draining()
    coach.observe(scene(381, 'on'))
    coach.observe(scene(385))
    middle = scene(386)
    if barrier in ('occluded', 'absent'): middle.visible = barrier
    if barrier in ('overflow', 'tipped'): middle.scene_issue = barrier
    if barrier == 'discontinuity': middle.discontinuity = True
    if barrier == 'flow': middle.flow = 'yes'
    if barrier == 'reassembled': middle = scene(386, 'on')
    if barrier == 'whole_setup_gone': middle.objects = {'carafe': 'absent', 'dripper': 'absent'}
    if barrier == 'gap': middle = scene(394)
    coach.observe(middle)
    coach.observe(scene(middle.t + 2))
    assert coach.phase is Phase.DRAIN
    # Reassembly permits a new independent pair, never completion from the old one.
    if barrier == 'reassembled':
        coach.observe(scene(middle.t + 4))
        assert coach.phase is Phase.DONE


@pytest.mark.parametrize('problem', ['duplicate', 'old', 'future', 'failed', 'incomplete',
                                    'too_soon', 'too_close', 'no_baseline', 'dry_carafe'])
def test_incomplete_or_nonindependent_evidence_never_completes(problem):
    coach = draining()
    if problem == 'incomplete': coach.pour_count = 2
    if problem == 'too_soon': coach.phase_since = coach.pour_end = 375
    if problem != 'no_baseline': coach.observe(scene(381, 'on'))
    coach.observe(scene(385, carafe_liquid='empty') if problem == 'dry_carafe' else scene(385))
    final = scene(389)
    if problem == 'duplicate': final.timings['scene_evidence_t'] = 385
    if problem == 'old': final.timings['scene_evidence_t'] = 380
    if problem == 'future': final.timings['scene_evidence_t'] = 390
    if problem == 'failed': final.timings.pop('qwen_scene')
    if problem == 'too_close': final = scene(386)
    if problem == 'dry_carafe': final.carafe_liquid = 'unknown'
    coach.observe(final)
    assert coach.phase is Phase.DRAIN


def test_current_active_pour_blocks_removal():
    coach = draining()
    coach.observe(scene(381, 'on'))
    coach.observe(scene(385))
    coach.pour_started = 387
    coach.observe(scene(389))
    assert coach.phase is Phase.DRAIN


def test_single_wide_absence_cannot_count_as_two_independent_signals():
    coach = draining()
    coach.observe(scene(381, 'on'))
    coach.observe(scene(385))
    assert coach.phase is Phase.DRAIN


@pytest.mark.parametrize('problem', ['too_old', 'prior_phase', 'failed_scene'])
def test_baseline_must_be_recent_successful_and_in_current_stage(problem):
    coach = draining()
    baseline = scene(381, 'on')
    if problem == 'prior_phase': baseline.timings['scene_evidence_t'] = 333
    if problem == 'failed_scene': baseline.timings.pop('qwen_scene')
    coach.observe(baseline)
    if problem == 'too_old':
        # Keep the camera stream continuous, but do not refresh the wide view.
        coach.observe(Observation(386, visible='clear', flow='no'))
    coach.observe(scene(391 if problem == 'too_old' else 385))
    coach.observe(scene(395 if problem == 'too_old' else 389))
    assert coach.phase is Phase.DRAIN


def test_scene_order_is_monotonic_even_after_interruption():
    coach = draining()
    coach.observe(scene(381, 'on'))
    coach.observe(scene(382, visible='occluded'))
    coach.observe(scene(383, 'on', timings={'scene_evidence_t': 381, 'qwen_scene': .4}))
    coach.observe(scene(385))
    coach.observe(scene(389))
    assert coach.phase is Phase.DRAIN


def test_leaving_and_reentering_drain_discards_old_scene_baseline():
    coach = draining()
    coach.observe(scene(381, 'on'))
    coach.observe(scene(385))
    coach.transition(Phase.CONFIRM, 'test_interruption')
    coach.transition(Phase.DRAIN, 'test_resume')
    # Allow the new stage's normal drain interval, keeping the stream continuous.
    for t in range(386, 416):
        coach.observe(Observation(t, visible='clear', flow='no'))
    coach.observe(scene(417))
    coach.observe(scene(421))
    assert coach.phase is Phase.DRAIN
    assert coach.drain_scene_on is None


def test_resume_pending_discards_candidate_even_after_recovery():
    coach = draining()
    coach.observe(scene(381, 'on'))
    coach.observe(scene(385))
    coach.resume_pending = True
    coach.observe(Observation(386, visible='clear', flow='unknown'))
    coach.resume_pending = False
    coach.observe(scene(389))
    coach.observe(scene(393))
    assert coach.phase is Phase.DRAIN
    assert coach.drain_scene_on is None


def test_second_real_drawdown_keeps_positive_liquid_evidence_from_first_off():
    rows = json.loads((Path(__file__).parent / 'fixtures/drawdown_225_second_20261204.json').read_text())
    coach = draining()
    for row in rows:
        coach.observe(Observation(**row))
        assert coach.phase is (Phase.DRAIN if row['t'] < 392.271 else Phase.DONE)
    assert len([e for e in coach.events if e.kind == 'phase' and e.key == 'done']) == 1


@pytest.mark.parametrize('liquid', ['empty', 'unknown'])
def test_second_off_only_needs_to_confirm_separation(liquid):
    coach = draining()
    coach.observe(scene(381, 'on'))
    coach.observe(scene(385))
    coach.observe(scene(389, carafe_liquid=liquid))
    assert coach.phase is Phase.DONE


@pytest.mark.parametrize('liquid', ['empty', 'unknown'])
def test_no_positive_first_off_liquid_evidence_never_completes(liquid):
    coach = draining()
    coach.observe(scene(381, 'on'))
    coach.observe(scene(385, carafe_liquid=liquid))
    coach.observe(scene(389, carafe_liquid=liquid))
    assert coach.phase is Phase.DRAIN
