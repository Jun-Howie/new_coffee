import cv2
import numpy as np

from coffee_helper.domain import Observation
from coffee_helper.scene_health import SceneHealth


def observation(t, **changes):
    return Observation(t, **({'visible': 'clear', 'objects': {'carafe': 'present', 'dripper': 'present'}} | changes))


def healthy():
    health = SceneHealth()
    health.feed_observation(observation(0), 'rinse')
    health.feed_observation(observation(1), 'rinse')
    assert health.snapshot()['status'] == 'ok'
    return health


def test_sustained_loss_recovery_and_new_episode():
    health = healthy()
    health.feed_observation(observation(2, visible='occluded'), 'rinse')
    revision = health.revision
    assert health.status == 'checking'
    health.feed_observation(observation(3.1, visible='occluded'), 'rinse')
    assert health.status == 'lost'
    health.feed_observation(observation(3.1), 'rinse')
    assert health.status == 'lost'
    health.feed_observation(observation(4), 'rinse')
    health.feed_observation(observation(4.6), 'rinse')
    assert health.status == 'ok' and health.revision > revision
    health.feed_observation(observation(5, visible='occluded'), 'rinse')
    health.feed_observation(observation(6.1, visible='occluded'), 'rinse')
    assert health.status == 'lost'


def test_missing_required_vessel_and_expected_removal():
    for phase in ('rinse', 'grounds', 'first_pour', 'wait'):
        health = healthy()
        for t in (2, 3.2):
            health.feed_observation(observation(t, objects={'carafe': 'present', 'dripper': 'absent'}), phase)
        assert health.snapshot()['reason'] == 'apparatus_missing'
        assert health.status == 'lost'
    for phase in ('discard_rinse', 'drawdown', 'done'):
        health = healthy()
        for t in (2, 3.2):
            health.feed_observation(observation(t, visible='absent'), phase)
        assert health.status == 'ok'


def test_model_uncertainty_preserves_healthy_camera():
    health = healthy()
    for t in (2, 3, 4):
        health.feed_observation(observation(t, visible='unknown'), 'rinse')
    assert health.status == 'ok'
    health.feed_observation(observation(5), 'rinse')
    health.feed_observation(observation(6), 'rinse')
    assert health.status == 'ok'
    for t in (7, 8, 10):
        health.feed_observation(observation(t, visible='unknown'), 'rinse')
    assert health.status == 'ok'
    assert health.reason is None


def test_clear_partial_equipment_evidence_stays_usable():
    health = SceneHealth()
    for t in (0, 2.8, 5.6, 8.4):
        health.feed_observation(observation(t, objects={'dripper': 'present', 'carafe': 'unknown'}), 'grounds')
    assert health.status == 'ok'
    assert health.reason is None


def test_initial_uncertainty_stays_pending_without_failure():
    health = SceneHealth()
    for t in (0, 3, 6, 20):
        health.feed_observation(observation(t, visible='unknown', objects={}), 'acquire')
    assert health.status == 'checking'
    assert health.reason == 'judgment_unavailable'


def test_clear_partial_equipment_can_recover_occlusion():
    health = healthy()
    for t in (2, 3.1):
        health.feed_observation(observation(t, visible='occluded'), 'grounds')
    for t in (4, 5):
        health.feed_observation(observation(t, objects={'dripper': 'present', 'carafe': 'unknown'}), 'grounds')
    assert health.status == 'ok'


def test_uncertainty_does_not_erase_confirmed_physical_loss():
    health = healthy()
    for t in (2, 3.1):
        health.feed_observation(observation(t, visible='occluded'), 'rinse')
    for t in (4, 7, 10):
        health.feed_observation(observation(t, visible='unknown'), 'rinse')
    assert health.status == 'lost'
    assert health.reason == 'view_occluded'


def test_cropped_absence_requires_fresh_full_view_confirmation():
    health = healthy()
    objects = {'dripper': 'present', 'carafe': 'absent'}
    for t in (2, 3.2, 5):
        health.feed_observation(observation(t, roi=[0, 0, 100, 100], objects=objects), 'grounds')
    assert health.status == 'ok'
    for t in (6, 7.2):
        health.feed_observation(observation(t, roi=[0, 0, 100, 100], objects=objects), 'grounds',
                                apparatus_overview=observation(t, objects=objects))
    assert health.status == 'lost'
    assert health.reason == 'apparatus_missing'
    for t in (8, 9.2):
        health.feed_observation(observation(t, roi=[0, 0, 100, 100], objects=objects), 'grounds')
    assert health.status == 'lost'
    for t in (10, 11.2):
        health.feed_observation(observation(t, roi=[0, 0, 100, 100], objects=objects), 'grounds',
                                apparatus_overview=observation(t))
    assert health.status == 'ok'


def test_reused_or_stale_overview_cannot_confirm_repeated_absence():
    health = healthy()
    objects = {'dripper': 'present', 'carafe': 'absent'}
    full = observation(2, objects=objects)
    for t in (2, 3.2, 11):
        health.feed_observation(observation(t, roi=[0, 0, 100, 100], objects=objects), 'grounds',
                                apparatus_overview=full)
        assert health.status != 'lost'
    for t in (21, 23):
        health.feed_observation(observation(t, roi=[0, 0, 100, 100], objects=objects), 'grounds',
                                apparatus_overview=observation(t - 9, objects=objects))
        assert health.status != 'lost'


def test_distinct_physical_causes_and_long_gaps_do_not_accumulate():
    health = healthy()
    health.feed_observation(observation(2, visible='occluded'), 'rinse')
    health.feed_observation(observation(3.2, visible='absent'), 'rinse')
    assert health.status == 'checking'
    health.feed_observation(observation(12, visible='absent'), 'rinse')
    assert health.status == 'checking'
    health.feed_observation(observation(13.2, visible='absent'), 'rinse')
    assert health.status == 'lost'


def test_new_unconfirmed_issue_does_not_relabel_established_loss():
    health = healthy()
    for t in (2, 3.2):
        health.feed_observation(observation(t, visible='occluded'), 'grounds')
    health.feed_observation(observation(4, objects={'carafe': 'present', 'dripper': 'absent'}), 'grounds')
    assert health.status == 'lost'
    assert health.reason == 'view_occluded'
    health.feed_observation(observation(5.2, objects={'carafe': 'present', 'dripper': 'absent'}), 'grounds')
    assert health.reason == 'apparatus_missing'


def test_alternating_missing_vessels_do_not_confirm_each_other():
    health = healthy()
    for t, missing in ((2, 'carafe'), (3.2, 'dripper'), (4.4, 'carafe'), (5.6, 'dripper')):
        objects = {'carafe': 'present', 'dripper': 'present'}
        objects[missing] = 'absent'
        health.feed_observation(observation(t, objects=objects), 'grounds')
        assert health.status == 'checking'
    health.feed_observation(observation(6.8, objects={'carafe': 'present', 'dripper': 'absent'}), 'grounds')
    assert health.status == 'lost'


def test_missing_vessel_recovers_without_requiring_unrelated_unknown_object():
    health = healthy()
    for t in (2, 3.2):
        health.feed_observation(observation(t, objects={'carafe': 'absent', 'dripper': 'present'}), 'grounds')
    assert health.status == 'lost'
    for t in (4, 5.2):
        health.feed_observation(observation(t, objects={'carafe': 'present', 'dripper': 'unknown'}), 'grounds')
    assert health.status == 'ok'


def test_fresh_full_view_recovers_missing_vessel_outside_crop():
    health = healthy()
    for t in (2, 3.2):
        health.feed_observation(observation(t, objects={'carafe': 'absent', 'dripper': 'present'}), 'grounds')
    for obs_t, full_t in ((5, 4), (7, 4.3)):
        health.feed_observation(observation(obs_t, visible='absent', objects={}, roi=[0, 0, 100, 100]),
                                'grounds', apparatus_overview=observation(full_t, objects={
                                    'carafe': 'present', 'dripper': 'unknown'}))
    assert health.status == 'lost'
    health.feed_observation(observation(8, visible='absent', objects={}, roi=[0, 0, 100, 100]),
                            'grounds', apparatus_overview=observation(4.7, objects={
                                'carafe': 'present', 'dripper': 'unknown'}))
    assert health.status == 'ok'


def test_full_view_recovery_does_not_override_other_physical_loss():
    health = healthy()
    for t in (2, 3.2):
        health.feed_observation(observation(t, visible='occluded'), 'grounds')
    for t in (4, 5.2):
        health.feed_observation(observation(t, visible='absent', objects={}, roi=[0, 0, 100, 100]),
                                'grounds', apparatus_overview=observation(t))
    assert health.status == 'lost'
    assert health.reason == 'view_occluded'


def test_missing_confirmation_uses_full_frame_time_for_debounce():
    health = healthy()
    objects = {'carafe': 'present', 'dripper': 'absent'}
    for obs_t, full_t in ((3, 2), (5, 2.5)):
        health.feed_observation(observation(obs_t, objects=objects, roi=[0, 0, 100, 100]), 'grounds',
                                apparatus_overview=observation(full_t, objects=objects))
    assert health.status == 'checking'
    health.feed_observation(observation(6, objects=objects, roi=[0, 0, 100, 100]), 'grounds',
                            apparatus_overview=observation(3.2, objects=objects))
    assert health.status == 'lost'


def jpeg(image):
    ok, encoded = cv2.imencode('.jpg', image)
    assert ok
    return encoded.tobytes()


def test_small_shift_is_ignored_and_persistent_blur_is_detected():
    rng = np.random.default_rng(7)
    image = rng.integers(0, 255, (288, 384), dtype=np.uint8)
    health = healthy()
    health.feed_overview(jpeg(image), 1, 'rinse')
    small = np.roll(image, 3, axis=1)
    health.feed_overview(jpeg(small), 2, 'rinse')
    assert health.status == 'ok'
    blurred = cv2.GaussianBlur(image, (61, 61), 12)
    health.feed_overview(jpeg(blurred), 3, 'rinse')
    health.feed_overview(jpeg(blurred), 4.2, 'rinse')
    assert health.snapshot()['reason'] == 'view_blurred'
    assert health.status == 'lost'
    health.feed_overview(jpeg(image), 5, 'rinse')
    health.feed_observation(observation(5), 'rinse')
    health.feed_overview(jpeg(image), 6, 'rinse')
    health.feed_observation(observation(6), 'rinse')
    assert health.status == 'ok'


def test_large_persistent_motion_blocks_and_stable_new_view_recovers():
    rng = np.random.default_rng(12)
    image = cv2.GaussianBlur(rng.integers(0, 255, (288, 384), dtype=np.uint8), (5, 5), 1)
    health = healthy()
    health.feed_overview(jpeg(image), 1, 'grounds')
    for t, offset in ((2, 64), (3.2, 128)):
        health.feed_overview(jpeg(np.roll(image, offset, axis=1)), t, 'grounds')
    assert health.status == 'lost'
    assert health.reason == 'camera_moved'
    health.feed_overview(jpeg(np.roll(image, 128, axis=1)), 4, 'grounds')
    health.feed_observation(observation(4), 'grounds')
    health.feed_observation(observation(5), 'grounds')
    assert health.status == 'ok'


def test_a_local_hand_does_not_count_as_camera_motion():
    rng = np.random.default_rng(19)
    image = rng.integers(0, 255, (288, 384), dtype=np.uint8)
    health = healthy()
    health.feed_overview(jpeg(image), 1, 'rinse')
    hand = image.copy()
    hand[90:170, 150:200] = 128
    health.feed_overview(jpeg(hand), 2, 'rinse')
    assert health.status == 'ok'


def test_unknown_objects_do_not_recover_operational_view():
    health = healthy()
    for t in (2, 3.1):
        health.feed_observation(observation(t, visible='occluded'), 'first_pour')
    for t in (4, 5, 6):
        health.feed_observation(observation(t, objects={'dripper': 'unknown', 'carafe': 'unknown'}), 'first_pour')
    assert health.status == 'lost'
    health.feed_observation(observation(7), 'first_pour')
    health.feed_observation(observation(7.6), 'first_pour')
    assert health.status == 'ok'


def test_initial_setup_can_identify_missing_equipment_without_losing_camera():
    health = SceneHealth()
    for t in (0, 1):
        health.feed_observation(observation(t, objects={'carafe': 'present', 'dripper': 'absent'}), 'dripper')
    assert health.status == 'ok'


def test_camera_stop_uses_elapsed_time_and_needs_fresh_evidence_to_recover():
    health = SceneHealth()
    health.feed_clock(100, 'rinse')
    assert health.reason is None
    image = np.full((72, 96), 140, np.uint8)
    health.feed_overview(jpeg(image), 101, 'rinse')
    health.feed_observation(observation(101), 'rinse')
    health.feed_observation(observation(102), 'rinse')
    for t in (102.1, 102.2, 105, 109.9):
        health.feed_clock(t, 'rinse')
    assert health.status == 'ok'
    health.feed_clock(110.1, 'rinse')
    revision = health.revision
    assert health.snapshot()['reason'] == 'camera_unavailable'
    for t in (110.2, 110.3, 111):
        health.feed_clock(t, 'rinse')
    assert health.revision == revision
    health.feed_observation(observation(109), 'rinse')
    assert health.status == 'lost'
    health.feed_overview(jpeg(image), 111, 'rinse')
    health.feed_observation(observation(111), 'rinse')
    health.feed_observation(observation(112), 'rinse')
    assert health.status == 'ok'


def test_overview_and_semantics_at_same_time_count_as_one_bad_sample():
    health = healthy()
    image = np.random.default_rng(12).integers(0, 255, (72, 96), np.uint8)
    health.feed_overview(jpeg(image), 1, 'rinse')
    health.feed_overview(jpeg(np.full_like(image, 100)), 3, 'rinse')
    health.feed_observation(observation(3, visible='unknown'), 'rinse')
    assert health._issue_count == 1
    assert health.status == 'checking'
    health.feed_observation(observation(4.2, visible='unknown'), 'rinse')
    assert health.status == 'lost'


def test_empty_table_is_expected_during_initial_setup():
    for phase in ('acquire', 'dripper'):
        health = SceneHealth()
        for t in (0, 1, 2):
            health.feed_observation(observation(t, visible='absent', objects={}), phase)
        assert health.status == 'ok'
        assert health.reason is None


def test_missing_assembled_equipment_is_abnormal_even_before_setup_advances():
    health = SceneHealth()
    health.feed_observation(observation(0), 'dripper')
    health.feed_observation(observation(1), 'dripper')
    for t in (2, 3.1):
        health.feed_observation(observation(t, visible='absent', objects={}), 'dripper')
    assert health.status == 'lost'
    assert health.reason == 'apparatus_missing'
