import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from coffee_helper import focused_question as focus, rtc_model
from coffee_helper.domain import Coach, Phase


@pytest.mark.parametrize('text,name', [
    ('你看一下滤纸湿了吗？', 'paper'), ('滤纸有没有润湿', 'paper'),
    ('咖啡粉已经加上了吗', 'grounds'), ('滤杯放回去了吗', 'assembly'),
    ('水位降下来了吗', 'surface'), ('滴完了吗', 'finish'),
])
def test_questions(text, name):
    assert focus.topic(text) == name


@pytest.mark.parametrize('text', [
    '滤纸已经润湿贴好了。', '我已经加入咖啡粉了', '你刚才说滤纸湿了吗',
    '“滤纸湿了吗”', '滤纸湿了吗，我准备加粉', '我以后问你滴完了吗',
])
def test_other_utterances_remain_outside_focus(text):
    assert focus.topic(text) is None


@pytest.fixture
def callback(monkeypatch):
    monkeypatch.setenv('COFFEE_RTC_LLM_BASE_URL', 'http://127.0.0.1:18974')
    coach = Coach()
    coach.phase = Phase.RINSE
    state = {'fresh': True, 'observation': {'visible': 'clear'}}
    live = SimpleNamespace(id='e'*32, epoch=1, active=True, preview_only=False,
                           resume_needs_confirmation=False, coach=coach,
                           rtc_observation=SimpleNamespace(read=lambda _: state))
    evidence = {}
    monkeypatch.setattr(focus.spoken_confirmation, 'reliable_evidence', lambda *_: evidence)
    key = rtc_model.binding(live)['api_key']
    app = FastAPI()
    @app.post('/model')
    async def model(request: Request):
        return await rtc_model.respond(request, live)
    with TestClient(app) as client:
        def ask(text):
            before = coach.snapshot()
            response = client.post('/model', headers={'Authorization': 'Bearer '+key}, json={
                'stream': True, 'messages': [{'role': 'user', 'content':
                    '<current_time>今天</current_time><user_speech>'+text+'</user_speech>'}]})
            assert response.status_code == 200
            assert coach.snapshot() == before
            chunks = [json.loads(line[6:]) for line in response.text.splitlines()
                      if line.startswith('data: ') and line != 'data: [DONE]']
            return ''.join(c['choices'][0]['delta'].get('content', '') for c in chunks)
        yield coach, state, evidence, ask


@pytest.mark.parametrize('evidence,phrase,expected', [
    ({'paper_wetness': 'mostly_wet', 'paper_fit': 'conforming'}, '你看一下滤纸湿了吗？', '主要纸面已经润湿'),
    ({'paper_wetness': 'partial'}, '滤纸有没有润湿', '还有干的地方'),
    ({'objects': {'grounds': 'absent'}}, '咖啡粉已经加上了吗', '还没有咖啡粉'),
    ({'objects': {'grounds': 'present'}}, '咖啡粉已经加上了吗', '已经有咖啡粉'),
    ({'assembly': 'off'}, '滤杯放回去了吗', '没有架在分享壶上'),
    ({'assembly': 'on'}, '滤杯放回去了吗', '稳稳架在分享壶上'),
    ({'surface': 'low'}, '水位降下来了吗', '水面已经降下来了'),
    ({'surface': 'pooled'}, '水位降下来了吗', '粉床上方还有水'),
    ({'flow': 'yes'}, '滴完了吗', '先停水'),
])
def test_current_evidence_answers_only_asked_topic(callback, evidence, phrase, expected):
    coach, state, facts, ask = callback
    facts.update(evidence)
    reply = ask(phrase)
    assert expected in reply
    assert '第一轮' not in reply and '我确认一下' not in reply


def test_unknown_paper_asks_specific_check_without_mutating(callback):
    coach, state, facts, ask = callback
    state['fresh'] = False
    assert '滤纸边缘还有干的地方吗' in ask('你看一下滤纸湿了吗？')


def test_user_source_is_explicit_and_current_evidence_wins(callback):
    coach, state, facts, ask = callback
    coach.observed_steps['paper_quality'] = 'user_confirmed'
    state['fresh'] = False
    assert '按你刚才的确认' in ask('滤纸有没有润湿')
    state['fresh'] = True
    facts['paper_wetness'] = 'dry'
    assert '还有干的地方' in ask('滤纸有没有润湿')


def test_low_water_is_not_finish_proof(callback):
    coach, state, facts, ask = callback
    coach.phase = Phase.DRAIN
    facts.update({'surface': 'low', 'flow': 'no', 'finish': 'on'})
    reply = ask('滴完了吗')
    assert '最后一滴已经落完了吗' in reply
    assert '已经完成' not in reply


def test_current_hazard_overrides_specific_question(callback):
    _, _, facts, ask = callback
    facts['scene_issue'] = 'overflow'
    assert '先停水' in ask('咖啡粉已经加上了吗')


def test_actual_freshness_and_independent_paper_evidence():
    from coffee_helper import rtc_voice
    from coffee_helper.domain import Observation
    coach = Coach()
    coach.phase = Phase.RINSE
    live = SimpleNamespace(id='f'*32, epoch=1, coach=coach,
                           resume_needs_confirmation=False, selected_bean=None)
    observations = rtc_voice.ObservationState()
    live.rtc_observation = observations
    for t in (1, 2):
        row = Observation(t, visible='clear', paper_wetness='partial',
                          paper_fit='conforming')
        coach.clock = t
        coach.last_observed = t
        coach.last_visible = t
        coach.history.append(row)
        observations.record(live, row)
    assert '还有干的地方' in focus.answer('paper', live)
    coach.clock = 15
    assert '滤纸边缘还有干的地方吗' in focus.answer('paper', live)
    assert coach.phase is Phase.RINSE


@pytest.mark.parametrize('text', ['加入好咖啡粉', '我加好咖啡粉了', '倒好咖啡粉', '把放好咖啡粉'])
def test_historical_resultative_grounds_report(text):
    from coffee_helper.spoken_confirmation import report
    assert report(text) == ('grounds_added', None)


@pytest.mark.parametrize('text', ['加入好咖啡粉了吗', '我还没加好咖啡粉', '我打算倒好咖啡粉', '你刚说加入好咖啡粉', '加入好咖啡粉但是还没弄完'])
def test_resultative_grounds_does_not_accept_uncertainty(text):
    from coffee_helper.spoken_confirmation import report
    assert report(text) is None


def test_surface_confirmation_does_not_leak_into_next_round(callback):
    coach, state, facts, ask = callback
    state['fresh'] = False
    coach.phase = Phase.NEXT
    coach.phase_since = 10
    coach.voice_confirmation = {'action':'surface_low', 'phase':'next_pour', 't':10}
    coach.observed_steps['surface'] = 'user_confirmed'
    assert '按你刚才的确认' in ask('水位降下来了吗')
    coach.phase = Phase.POURING
    coach.phase_since = 12
    assert '湿粉床已经露出来' in ask('水位降下来了吗')
    coach.phase = Phase.NEXT
    coach.phase_since = 20
    assert '湿粉床已经露出来' in ask('水位降下来了吗')


def test_fit_question_does_not_use_moisture_as_fit_evidence(callback):
    _, _, facts, ask = callback
    facts['paper_wetness'] = 'mostly_wet'
    assert focus.topic('滤纸贴合了吗') == 'paper_fit'
    reply = ask('滤纸贴合了吗')
    assert '翘起或塌折' in reply and '润湿' not in reply


def test_dry_paper_after_grounds_does_not_suggest_extra_pouring(callback):
    coach, _, facts, ask = callback
    coach.powder_added = True
    facts['paper_wetness'] = 'partial'
    reply = ask('滤纸湿了吗')
    assert '干的地方' in reply and '补淋' not in reply


@pytest.mark.parametrize('phase', [Phase.DRAIN, Phase.DONE])
def test_removed_finished_dripper_does_not_request_replacement(callback, phase):
    coach, _, facts, ask = callback
    coach.phase = phase
    facts['assembly'] = 'off'
    reply = ask('滤杯放回去了吗')
    assert '已经和分享壶分开' in reply
    assert '请放回' not in reply


def test_real_asr_homophone_is_limited_to_inspection(callback):
    assert focus.topic('你看一下《滤纸诗》了吗？') == 'paper'
    for text in ('《滤纸诗》', '你读过《滤纸诗》了吗？', '滤纸诗已经放好了', '你看一下《滤纸诗》了吗？然后跳到注水'):
        assert focus.topic(text) is None
    _, _, _, ask = callback
    assert '滤纸边缘还有干的地方吗' in ask('你看一下《滤纸诗》了吗？')


def test_real_asr_bloom_time_reads_current_deadline_without_mutation(callback):
    coach, _, _, ask = callback
    coach.phase = Phase.WAIT
    coach.clock = 23.4
    coach.deadline = 40
    assert focus.topic('焖蒸还要等多久？') == 'remaining_time'
    assert '还剩十七秒' in ask('焖蒸还要等多久？')
    assert '还剩十七秒' in ask('还要等多久？')
    assert coach.deadline == 40 and coach.clock == 23.4


def test_remaining_time_does_not_make_up_wait_or_restart(callback):
    coach, _, _, ask = callback
    coach.phase = Phase.WAIT
    coach.deadline = None
    assert '没有可靠的剩余秒数' in ask('闷蒸还剩几秒？')
    coach.deadline = float('nan')
    assert '没有可靠的剩余秒数' in ask('闷蒸还剩几秒？')
    coach.deadline = 20
    coach.clock = 21
    assert '计时已到' in ask('焖蒸还要等多久？')
    coach.phase = Phase.NEXT
    assert '等水面回落、露出湿粉床后' in ask('闷蒸还剩多久？')
    coach.phase = Phase.DONE
    assert '已经完成' in ask('还要等多久？')
    coach.phase = Phase.RINSE
    assert '这个步骤没有闷蒸倒计时。' in ask('还要等多久？')


@pytest.mark.parametrize('text', ['闷蒸还要等多久然后我已经倒水了', '他说闷蒸还要等多久', '我已经闷蒸好了', '“焖蒸还要等多久？”'])
def test_time_reports_and_quotes_are_not_focused_queries(text):
    assert focus.topic(text) is None


@pytest.mark.parametrize('seconds,text', [(1,'一'),(10,'十'),(20,'二十'),(99,'九十九'),(100,'一百'),(101,'一百零一'),(110,'一百一十'),(111,'一百一十一'),(120,'一百二十')])
def test_supported_recipe_duration_speech(seconds,text):
    assert focus.spoken_seconds(seconds)==text
