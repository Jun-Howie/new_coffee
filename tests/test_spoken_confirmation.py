"""Explicit user reports advance only their current authorized brew action."""
from copy import deepcopy

import pytest

from coffee_helper import rtc_omni
from coffee_helper.domain import Coach, Observation, Phase, Recipe
from coffee_helper.spoken_confirmation import next_instruction, report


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
    assert coach.phase is Phase.NEXT
    coach.tick(41)
    assert coach.confirm_spoken('pour_ended', turn_id='round3', round_number=3)
    assert coach.phase is Phase.DRAIN and coach.drain_deadline == 71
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


def test_zero_bloom_and_middle_round_continue_directly():
    coach=Coach(Recipe(pours=3,bloom_seconds=0))
    coach.phase=Phase.FIRST
    coach.powder_added=True
    assert coach.confirm_spoken('pour_ended',turn_id='one',round_number=1)
    assert coach.phase is Phase.NEXT
    assert coach.confirm_spoken('pour_ended',turn_id='two',round_number=2)
    assert coach.phase is Phase.NEXT
    assert coach.confirm_spoken('pour_ended',turn_id='three',round_number=3)
    assert coach.phase is Phase.DRAIN


def test_explicit_compatibility_recipe_can_keep_surface_gate():
    coach=Coach(Recipe(pours=3,bloom_seconds=0,wait_between_pours=True))
    coach.phase=Phase.NEXT
    coach.powder_added=True
    coach.pour_count=1
    assert coach.confirm_spoken('pour_ended',turn_id='two',round_number=2)
    assert coach.phase is Phase.BETWEEN
    assert confirm(coach,'surface_low')
    assert coach.phase is Phase.NEXT


def test_recipe_measurements_drive_spoken_instructions():
    coach=Coach(Recipe(pours=2,dose_grams=18,water_temperature_c=92,
                       total_water_grams=300,pour_water_grams=(60,240),
                       bloom_seconds=25,total_duration_seconds=180,
                       water_flow='测试大水流'))
    coach.phase=Phase.GROUNDS
    assert '18克咖啡粉' in next_instruction(coach)
    coach.phase=Phase.FIRST
    first=next_instruction(coach)
    assert '测试大水流' in first and '60克水' in first and '92°C' in first
    assert '均匀注水' in first and '画圈' not in first
    coach.phase=Phase.WAIT
    assert '25秒闷蒸' in next_instruction(coach)
    coach.phase=Phase.NEXT;coach.pour_count=1
    second=next_instruction(coach)
    assert '240克水' in second and '累计到300克' in second
    coach.phase=Phase.DRAIN
    finish=next_instruction(coach)
    assert '300克水' in finish and '180秒' in finish

    authoritative=Coach()
    authoritative.phase=Phase.NEXT;authoritative.pour_count=2
    third=next_instruction(authoritative)
    assert '水流更大、更快' in third and '70克水' in third and '累计到240克' in third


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


@pytest.mark.parametrize('text', [
    '润脂水倒掉了',
    '我已经倒掉润脂水了',
    '把润脂水倒干净了',
    '倒掉润脂水了',
])
def test_rinse_fat_homophone_is_discarded_water(text):
    assert report(text) == ('rinse_discarded', None)
    assert report(text, 'discard_rinse') == ('rinse_discarded', None)


@pytest.mark.parametrize('text', [
    '润脂水倒掉了，滤杯放回去了',
    '润脂水已经倒掉了，分享壶架回来了',
    '润脂水倒掉了然后分享壶放回来了',
])
def test_rinse_fat_water_plus_return_is_prepared(text):
    assert report(text) == ('rinse_prepared', None)


@pytest.mark.parametrize('text', [
    '分享壶架回来了',
    '分享壶放回来了',
    '滤杯架回来了',
    '分享壶嫁回来了',
])
def test_carafe_return_homophones_put_the_dripper_back(text):
    from coffee_helper.spoken_confirmation import discard_dripper_returned
    assert report(text) == ('dripper_returned', None)
    assert report(text, 'discard_rinse') == ('dripper_returned', None)
    assert discard_dripper_returned(text)
    assert rtc_omni.controlled_completion(text, 'discard_rinse') == ('dripper_returned', None)


@pytest.mark.parametrize('text', [
    '分享壶架回来了吗',
    '分享壶架回来了？',
    '还没分享壶架回来',
    '没把滤杯架回来',
    '准备把分享壶放回来',
    '打算分享壶架回来了',
    '“分享壶架回来了”',
    '如果分享壶架回来了',
])
def test_return_homophone_keeps_question_negation_and_quote_rejected(text):
    from coffee_helper.spoken_confirmation import discard_dripper_returned
    assert report(text) is None
    assert report(text, 'discard_rinse') is None
    assert discard_dripper_returned(text) is False
    assert rtc_omni.controlled_completion(text, 'discard_rinse') is None


@pytest.mark.parametrize('text,number', [
    ('我已经注完第一轮水了', 1),
    ('注完第一轮了', 1),
    ('已经住完第一轮了', 1),
    ('第一轮注水完了', 1),
    ('我注完第二轮水了', 2),
    ('住完第二轮了', 2),
])
def test_verb_first_pour_and_zhuwan_homophone(text, number):
    assert report(text) == ('pour_ended', number)
    assert report(text, 'first_pour') == ('pour_ended', number)
    assert rtc_omni.controlled_completion(text, 'pouring') == ('pour_ended', number)


@pytest.mark.parametrize('text', [
    '注完第一轮了吗',
    '我已经注完第一轮水了？',
    '还没注完第一轮',
    '没注完第一轮',
    '准备注完第一轮了',
    '打算注完第二轮水了',
    '“已经住完第一轮了”',
    '他说我已经注完第一轮水了',
])
def test_pour_homophone_keeps_question_negation_plan_and_quote_rejected(text):
    assert report(text) is None
    assert report(text, 'first_pour') is None
    assert rtc_omni.controlled_completion(text, 'pouring') is None


def test_rewind_preparation_steps_back_only_before_the_first_pour():
    coach = Coach()
    coach.phase = Phase.FIRST
    coach.clock = 8
    coach.phase_since = 1
    coach.powder_added = True
    coach.quality_confirmed = True
    coach.disposal_confirmed = True
    coach.dripper_returned = True
    coach.voice_confirmation = {'action': 'grounds_added', 'source': 'user'}
    coach.pending_actions.add('paper_checked')
    assert coach.rewind_preparation('grounds')
    assert coach.phase is Phase.GROUNDS
    assert coach.phase_since == 8
    assert coach.voice_confirmation is None
    assert coach.powder_added is False
    assert 'paper_checked' not in coach.pending_actions
    assert coach.disposal_confirmed and coach.dripper_returned
    event = coach.events[-1]
    assert event.kind == 'phase' and event.key == 'grounds'
    assert event.payload == {'previous': 'first_pour', 'reason': 'user_rollback'}
    assert coach.rewind_preparation('grounds') is False
    coach.pour_count = 1
    coach.phase = Phase.FIRST
    assert coach.rewind_preparation('paper') is False
    assert coach.phase is Phase.FIRST


def test_repeated_paper_report_keeps_visual_fact_provenance():
    coach=Coach()
    coach.phase=Phase.DISCARD
    coach.quality_confirmed=True
    coach.observed_steps.update(rinse='observed', paper_quality='visual')
    assert confirm(coach,'paper_rinsed')
    assert coach.observed_steps['rinse']=='observed'
    assert coach.observed_steps['paper_quality']=='visual'


@pytest.mark.parametrize('text', [
    '我已经倒完了，接下来干什么？',
    '我已经倒完了，现在。',
    '喂，我倒完了。',
    '哇，要死不活的！我已经倒完了，接下来干什么？',
    '我已经做完这一步了，下一步干什么？',
])
def test_live_discard_rinse_reports_advance_to_grounds(text):
    action = report(text, 'discard_rinse')
    assert action == ('rinse_prepared', None)
    coach = Coach()
    coach.phase = Phase.DISCARD
    coach.quality_confirmed = True
    assert coach.confirm_spoken(action[0], turn_id='live')
    assert coach.phase is Phase.GROUNDS


def test_live_rinse_homophone_and_generic_completion():
    assert report('我已经重拾了。', 'rinse') == ('paper_rinsed', None)
    assert report('我已经做完这一步了，下一步干什么？', 'rinse') == ('paper_rinsed', None)
    assert report('我已经做完这一步了，下一步干什么？', 'paper') == ('paper_placed', None)
    coach = Coach()
    coach.phase = Phase.RINSE
    assert coach.confirm_spoken('paper_rinsed', turn_id='h')
    assert coach.phase is Phase.DISCARD


@pytest.mark.parametrize('phase,start', [('paper', Phase.PAPER), ('rinse', Phase.RINSE)])
@pytest.mark.parametrize('text,action', [
    ('我已经倒掉滤纸水了，直接告诉我下一步干什么吧。', 'rinse_discarded'),
    ('我已经润湿滤纸并倒掉滤纸水了，直接告诉我下一步干什么。', 'prep_ready'),
])
def test_early_disposal_report_catches_up_to_grounds_not_beyond(phase, start, text, action):
    parsed = report(text, phase)
    assert parsed == (action, None)
    coach = Coach()
    coach.phase = start
    coach.pending_actions.add('paper_checked')
    assert coach.confirm_spoken(parsed[0], turn_id='catchup')
    assert coach.phase is Phase.GROUNDS
    assert coach.pour_count == 0 and not coach.powder_added


@pytest.mark.parametrize('text', [
    '我还没倒完', '你看看我放好了吗？', '滤杯里的水要到哪里？', '我已经加咖啡粉了吗？',
])
def test_live_negative_and_question_guards_stay_rejected(text):
    for phase in ('paper', 'rinse', 'discard_rinse', 'grounds'):
        assert report(text, phase) is None


@pytest.mark.parametrize('text,phase,expected', [
    ('OK，好，小熊，我们已经放好咖啡粉了，接下来干什么？', 'grounds', ('grounds_added', None)),
    ('啊，小熊，我们已经放好咖啡粉了，接下来干什么？', 'grounds', ('grounds_added', None)),
    ('我们放好咖啡粉了，接下来干什么？', 'grounds', ('grounds_added', None)),
    ('我已经放好滤纸并润湿了。', 'paper', ('paper_rinsed', None)),
    ('因为你是会的嘛，所以你跑的会比较快。啊，我已经认识滤纸了。', 'rinse', ('paper_rinsed', None)),
    ('好了，我们第二轮做水结束了，小熊。', 'next_pour', ('pour_ended', 2)),
    ('嗯，其实是能识别到的。小熊，我们其实做做完第二轮水了，接下来要做什么？', 'next_pour', ('pour_ended', 2)),
    ('绿杯已经放好了。', 'dripper', ('dripper_placed', None)),
    ('分香壶和绿杯架好了。', 'dripper', ('dripper_placed', None)),
    ('绿纸放好了。', 'paper', ('paper_placed', None)),
    ('我已经倒掉润湿水了。', 'discard_rinse', ('rinse_discarded', None)),
    ('我开始第一段注水了。', 'first_pour', ('pour_started', 1)),
    ('我开始第二轮注水了。', 'next_pour', ('pour_started', 2)),
    ('第一段注水停水了。', 'pouring', ('pour_ended', 1)),
    ('已经滴滤完成可以出杯了。', 'drawdown', ('brew_finished', None)),
])
def test_asr_shells_homophones_and_chat_prefix(text, phase, expected):
    assert report(text, phase) == expected


@pytest.mark.parametrize('text,phase', [
    ('我们还没放好咖啡粉', 'grounds'),
    ('我们还要第三轮吗？', 'next_pour'),
    ('认识滤纸吗？', 'rinse'),
    ('我已经认识滤纸了', None),
])
def test_asr_shell_negatives_stay_rejected(text, phase):
    assert report(text, phase) is None


def test_elliptical_report_with_inverted_already_uses_heard_offer():
    import time
    from types import SimpleNamespace
    from coffee_helper import omni_preparation
    coach = SimpleNamespace(phase=Phase.DRIPPER, phase_since=1.0)
    live = SimpleNamespace(epoch=1, coach=coach, bean_selection_revision=0, _omni_user_sequence=2)
    marker = object()
    live._omni_prep_offer = {'scope': omni_preparation.scope(live, marker), 'action': 'dripper_placed',
                             'sequence': 1, 'heard_at': time.monotonic()}
    assert omni_preparation.report(live, '我放好了，已经。', marker) == ('dripper_placed', None)


@pytest.mark.parametrize('text,phase,expected', [
    ('嗯，我已经放入好滤纸了。', 'paper', ('paper_placed', None)),
    ('我已经放进好滤纸了。', 'paper', ('paper_placed', None)),
    ('我把滤纸放入好了。', 'paper', ('paper_placed', None)),
    ('滤纸已经放入滤杯里了。', 'paper', ('paper_placed', None)),
    ('滤纸放进滤杯里了。', 'paper', ('paper_placed', None)),
    ('我已经装好滤纸了。', 'paper', ('paper_placed', None)),
    ('滤杯已经放上去了。', 'acquire', ('dripper_placed', None)),
    ('我已经架稳滤杯了。', 'dripper', ('dripper_placed', None)),
    ('滤纸已经润好了。', 'rinse', ('paper_rinsed', None)),
    ('我已经润好滤纸了。', 'rinse', ('paper_rinsed', None)),
    ('我已经放入好咖啡粉了。', 'grounds', ('grounds_added', None)),
    ('咖啡粉已经放入好了。', 'grounds', ('grounds_added', None)),
    ('我泡好滤纸了。', 'paper', ('paper_placed', None)),
    ('我已经加入咖啡粉了，你要确认一下吗？', 'grounds', ('grounds_added', None)),
    ('第二次注水我做好了。', 'next_pour', ('pour_ended', 2)),
    ('啊，我已经做好第一段注水了。', 'pouring', ('pour_ended', 1)),
    ('嗯，我也做好润纸了。', 'rinse', ('paper_rinsed', None)),
    ('我这一部分好了。', 'paper', ('paper_placed', None)),
])
def test_compound_verb_completion_variants_confirmed_immediately(text, phase, expected):
    assert report(text, phase) == expected
    assert rtc_omni.controlled_completion(text, phase) == expected


@pytest.mark.parametrize('text,phase', [
    ('我还没放入好滤纸', 'paper'),
    ('放入好滤纸了吗？', 'paper'),
    ('准备放入好滤纸', 'paper'),
    ('滤纸润好了吗？', 'rinse'),
])
def test_compound_verb_questions_and_negations_stay_rejected(text, phase):
    assert report(text, phase) is None
    assert rtc_omni.controlled_completion(text, phase) is None
