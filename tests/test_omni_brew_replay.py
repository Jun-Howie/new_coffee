"""Replay a cup with committed speech and the original HTTP clock boundary.

The source-time anchors follow the 2026-11-24 17:21 recording and its later
RTC replay in /tmp/coffee-two-blockers.nZcPQp0x/live-acceptance.json. Speech is
simulated here. This does not replay image inference, ASR, or speaker output.
"""
import json

import pytest

from coffee_helper import rtc_omni
from test_rtc_voice import rtc_env


@pytest.fixture
def cup(rtc_env, monkeypatch):
    monkeypatch.setenv('COFFEE_RTC_PROVIDER', 'omni')
    result = rtc_env.client.post('/api/live/start', json={
        'experience': True, 'voice_transport': 'rtc', 'source': 'file',
        'pours': 3, 'bloom': 20,
    })
    assert result.status_code == 200, result.text
    identifier = result.json()['session']
    live = rtc_env.server.http_lives[identifier].live
    yield rtc_env.client, identifier, live
    assert rtc_env.client.delete('/api/live/' + identifier).status_code == 200


class CupReplay:
    def __init__(self, cup):
        self.client, self.identifier, self.live = cup
        self.sequence = 0
        self.turn = 0
        self.gate = rtc_omni.GuidanceGate()

    def clock(self, seconds):
        self.sequence += 1
        result = self.client.post('/api/live/' + self.identifier + '/push', json={
            'sequence': self.sequence,
            'messages': [{'kind': 'text', 'value': {'type': 'clock', 't': seconds}}],
        })
        assert result.status_code == 200, result.text

    def say(self, text, seconds=None, *, expected_phase=None, accepted=True, action=None, round_number=None):
        if seconds is not None:
            self.clock(seconds)
        self.turn += 1
        event = {'type': 'input_audio_transcription.committed',
                 'item_id': f'replay-{self.turn}',
                 'source_identity': {'epoch': 1, 'configuration_revision': 1,
                                     'input_revision': self.turn},
                 'record': {'current': {'text': text, 'rejected': False}}}
        self.client.portal.call(rtc_omni.committed, self.live, event)
        logs = [json.loads(row) for row in
                (self.live.logdir / 'voice-session.jsonl').read_text().splitlines()]
        result = next(row for row in reversed(logs) if row['event'] == 'omni_user_commit')
        if action:
            assert result['reason'] == 'awaiting_model_response'
            self.gate.note_input(self.live, event)
            arguments = {'action': action}
            if round_number is not None:
                arguments['round_number'] = round_number
            call = {'type': 'response.tool.call', 'name': rtc_omni.CONFIRM_TOOL_NAME,
                    'call_id': f'call-{self.turn}', 'source_identity': event['source_identity'],
                    'response_id': f'response-{self.turn}', 'arguments': arguments}
            async def submit():
                return await self.gate.dispatch_tool(self.live, call, connection=None)
            result = self.client.portal.call(submit)
            assert self.client.portal.call(submit) == result
        assert result['accepted'] is accepted, (text, result)
        if expected_phase:
            assert self.live.coach.phase.value == expected_phase, text
        snapshot = rtc_omni.state(self.live)
        assert snapshot['fresh'] is False and snapshot['observation'] is None
        assert snapshot['visual_available'] is True
        print(json.dumps({'event': 'spoken_replay', 'source_seconds': self.live.last_tick,
                          'text': text, 'accepted': accepted,
                          'phase': snapshot['phase'], 'pours': self.live.coach.pour_count,
                          'bloom_deadline': self.live.coach.deadline,
                          'drain_deadline': self.live.coach.drain_deadline}, ensure_ascii=False))
        return event


def test_historical_three_pour_cup_completes_from_committed_speech(cup):
    replay = CupReplay(cup)
    replay.say('我想选择这个云南的梦莲卡蒂姆的豆子，可以吗？', expected_phase='acquire')
    assert replay.live.selected_bean['id'] == 'yunnan_catimor'
    chosen = replay.client.get('/api/live/' + replay.identifier + '/poll').json()['messages'][0]
    assert chosen['type'] == 'bean_selected' and chosen['source'] == 'voice'
    assert chosen['bean']['id'] == 'yunnan_catimor'
    replay.say('滤杯放好了，你看一下。', 12.93, expected_phase='paper', action='dripper_placed')
    replay.say('滤纸放好了。', 80.13, expected_phase='rinse', action='paper_placed')
    replay.say('滤纸润湿贴好了。', 144.03, expected_phase='discard_rinse', action='paper_rinsed')
    replay.say('润纸水倒掉了。', 167.432, expected_phase='grounds', action='rinse_discarded')
    replay.say('滤杯放回去了。', 194.131, expected_phase='grounds', accepted=False, action='dripper_returned')
    replay.say('咖啡粉加好了。', 207.33, expected_phase='first_pour', action='grounds_added')
    assert replay.live.coach.pour_count == 0 and replay.live.coach.deadline is None

    replay.say('我已经完成第一轮注水了。', 261.995, expected_phase='wait', action='pour_ended', round_number=1)
    deadline = replay.live.coach.deadline
    assert deadline == pytest.approx(281.995)
    replay.say('第二轮注水完成了。', 270, expected_phase='wait', accepted=False, action='pour_ended', round_number=2)
    assert replay.live.coach.deadline == deadline and replay.live.coach.pour_count == 1
    replay.clock(deadline)
    assert replay.live.coach.phase.value == 'next_pour'
    replay.say('第二轮注水完成了。', 309.33, expected_phase='intermediate_wait', action='pour_ended', round_number=2)
    replay.say('第三轮注水完成了。', 310, expected_phase='intermediate_wait', accepted=False, action='pour_ended', round_number=3)
    replay.say('水位降下来了。', 311.129, expected_phase='next_pour', action='surface_low')
    replay.say('第三轮注水完成了。', 333.845, expected_phase='drawdown', action='pour_ended', round_number=3)
    replay.clock(394.0)
    assert replay.live.coach.phase.value == 'drawdown'
    assert replay.live.coach.observed_steps.get('finish') is None
    event = replay.say('最后一滴滴完了。', 394.966, expected_phase='done', action='brew_finished')
    turns = len(replay.live.coach.spoken_turns)
    replay.client.portal.call(rtc_omni.committed, replay.live, event)
    assert len(replay.live.coach.spoken_turns) == turns
    assert replay.live.coach.pour_count == 3
    assert replay.live.coach.observed_steps['finish'] == 'user_confirmed'
    assert not replay.live.coach.history and replay.live.stats['inferences'] == 0


def test_explicit_corrections_with_questions_rewind_without_a_model_tool_call(cup):
    replay = CupReplay(cup)
    replay.say('我选云南', expected_phase='acquire')
    replay.say('滤杯放好了', expected_phase='paper', action='dripper_placed')
    replay.say('滤纸放好了', expected_phase='rinse', action='paper_placed')
    replay.say('哎哎哎！我他妈还没放好滤杯呢，你怎么就架滤纸开始了？', expected_phase='dripper')
    assert replay.live.omni_preparation_override == 'dripper'
    assert 'paper' not in replay.live.coach.observed_steps
    replay.say('滤杯放好了', expected_phase='paper', action='dripper_placed')
    replay.say('滤纸放好了', expected_phase='rinse', action='paper_placed')
    event = replay.say('接下来呢？我还没放滤纸呢，你怎么就加咖啡粉了？', expected_phase='paper')
    version = replay.live.coach.phase_since
    replay.client.portal.call(rtc_omni.committed, replay.live, event)
    assert replay.live.coach.phase_since == version
    assert replay.live.omni_preparation_override == 'paper'


@pytest.mark.parametrize('text', ['如果我还没放滤纸，你会怎么办？', '我还没放滤纸吗？',
                                  '我还没放滤纸？', '他说：“我还没放滤纸呢。”', '滤纸还没放好吗？'])
def test_questions_and_hypotheticals_do_not_trigger_fast_rollback(text):
    assert rtc_omni.preparation_correction(text) is None


def test_dec8_paper_reply_rejoins_workflow_and_completes_cup(cup):
    replay = CupReplay(cup)
    preference = replay.say('我想喝果香的。', accepted=False)
    rtc_omni.note_bean_output(replay.live, {'type': 'response.utterance', 'response_id': 'offer',
        'utterance_id': 'rec', 'source_identity': preference['source_identity'],
        'text': '那试试埃塞俄比亚耶加雪啡吧，莓果和樱桃的香气特别突出。'})
    rtc_omni.note_bean_output(replay.live, {'type': 'playback.completed', 'response_id': 'offer',
                                            'utterance_id': 'rec'})
    agreement = replay.say('我们试试吧。', accepted=False)
    call = {'type': 'response.tool.call', 'name': rtc_omni.CHOOSE_TOOL_NAME,
            'response_id': 'select', 'source_identity': agreement['source_identity'],
            'arguments': {'bean_id': 'ethiopia_74110', 'transcript': '我们试试吧。',
                          'evidence': '试试吧', 'basis': 'accept_recommendation'}}
    gate = rtc_omni.GuidanceGate()
    async def submit():
        return await gate.dispatch_tool(replay.live, call, connection=None)
    selection = replay.client.portal.call(submit)
    assert selection['accepted'] and selection['bean']['id'] == 'ethiopia_74110'
    replay.say('你看一下，我已经放好滤杯了。', 40, expected_phase='paper', action='dripper_placed')
    replay.live.omni_stage = True
    out_of_order = {'type': 'response.utterance', 'response_id': 'skip',
                    'text': '好嘞，滤纸放好了，下一步咱们用热水把滤纸冲湿，让它完全贴紧杯壁。'}
    assert not gate.allow(replay.live, out_of_order)
    assert not gate.allow(replay.live, {'type': 'response.audio.delta', 'response_id': 'skip'})
    instruction = '你把它往下按一按，让滤纸和杯壁贴合好，然后跟我说一声就行。'
    rtc_omni.omni_preparation.observe(replay.live, {'type': 'response.utterance', 'response_id': 'paper',
                                                    'utterance_id': 'instruction', 'text': instruction}, None)
    rtc_omni.omni_preparation.observe(replay.live, {'type': 'playback.completed', 'response_id': 'paper',
                                                    'utterance_id': 'instruction'}, None)
    replay.say('好了。', 113, expected_phase='rinse', action='paper_placed')
    replay.say('我做好啦，我做好啦，小熊。', 170, expected_phase='discard_rinse', action='paper_rinsed')
    replay.say('小熊，我倒好啦。', 209, expected_phase='grounds', action='rinse_discarded')
    assert replay.live.coach.disposal_confirmed
    assert not replay.live.coach.dripper_returned
    assert replay.live.coach.observed_steps['rinse'] == 'user_confirmed'
    assert rtc_omni.state(replay.live)['confirmation_source'] == 'user'
    replay.say('滤杯放回去了。', 220, expected_phase='grounds', accepted=False, action='dripper_returned')
    replay.say('咖啡粉加好了。', 233, expected_phase='first_pour', action='grounds_added')
    replay.say('我已经完成第一轮注水了。', 270, expected_phase='wait', action='pour_ended', round_number=1)
    replay.clock(replay.live.coach.deadline)
    replay.say('第二轮注水完成了。', 311, expected_phase='intermediate_wait', action='pour_ended', round_number=2)
    replay.say('水位降下来了。', 320, expected_phase='next_pour', action='surface_low')
    replay.say('第三轮注水完成了。', 344, expected_phase='drawdown', action='pour_ended', round_number=3)
    replay.say('最后一滴滴完了。', 400, expected_phase='done', action='brew_finished')
    assert replay.live.coach.pour_count == 3


@pytest.mark.parametrize('rounds', [2, 3])
def test_camera_alone_advances_the_selected_cup_from_setup_to_serving(cup, rounds):
    from coffee_helper.omni_brew_workflow import BrewWorkflow, WORKFLOW_ID

    replay = CupReplay(cup)
    replay.say('我选云南', expected_phase='acquire')
    live = replay.live
    live.coach.recipe.pours = rounds
    live.coach.recipe.bloom_seconds = 30
    sent = []
    published = []
    original_send = live.send
    async def capture(message):
        published.append(message)
        await original_send(message)
    live.send = capture

    async def send(message):
        sent.append(message)

    async def run():
        flow = BrewWorkflow(live, send)
        await flow.observe({'type': 'session.ready'})
        await flow.tick(greeting_done=True)
        request = sent[-1]['request_id']
        run = {'workflow_id': WORKFLOW_ID, 'run_id': 'camera-cup'}
        await flow.observe({'type': 'workflow.result', 'request_id': request, 'result': run})
        await flow.observe({'type': 'workflow.observation', **run, 'seq': 1,
                            'source': {'frame_capture_us': [1_000_000]},
                            'facts': {'dripper_seated': 'unknown'}})
        assert live.coach.phase.value == 'dripper'
        steps = [('setup', 'paper'), ('paper', 'rinse'), ('rinse', 'discard_rinse'),
                 ('discard', 'grounds'), ('grounds', 'first_pour'),
                 ('start_pour_1', 'pouring'), ('pour_1', 'wait'), ('bloom', 'next_pour'),
                 ('start_pour_2', 'pouring')]
        if rounds == 3:
            steps += [('pour_2', 'intermediate_wait'), ('low_3', 'next_pour'),
                      ('start_pour_3', 'pouring')]
        steps += [(f'pour_{rounds}', 'drawdown'), ('finish', 'done')]
        for seq, (node, phase) in enumerate(steps, 2):
            await flow.observe({'type': 'workflow.node', **run, 'seq': seq,
                                'time_ms': seq * 1000, 'node': node, 'status': 'completed'})
            assert live.coach.phase.value == phase, node
            state = next(message['state'] for message in reversed(published) if message['type'] == 'state')
            assert state['phase'] == phase and state['next_action']['instruction']
            if node == 'setup':
                assert state['next_action']['key'] == 'paper'
            if node == 'pour_1':
                assert '30秒' in state['next_action']['instruction']
        assert live.coach.pour_count == rounds
        assert all(live.coach.observed_steps[key] == 'observed'
                   for key in ('dripper', 'paper', 'rinse', 'rinse_discarded', 'grounds', 'finish'))
        assert not live.coach.spoken_turns
    replay.client.portal.call(run)


def test_dec8_reported_rinse_and_discard_resume_visual_grounds(cup):
    from coffee_helper.omni_brew_workflow import BrewWorkflow, WORKFLOW_ID

    replay = CupReplay(cup)
    replay.say('我选云南', expected_phase='acquire')
    replay.say('滤杯架好了', action='dripper_placed', expected_phase='paper')
    replay.say('滤纸放好了', action='paper_placed', expected_phase='rinse')
    replay.say('我已经润湿滤纸了，你看到了吗？', action='paper_rinsed', expected_phase='discard_rinse')
    replay.say('润纸水倒掉了，然后呢？', action='rinse_discarded', expected_phase='grounds')
    live = replay.live
    sent = []

    async def send(event):
        sent.append(event)

    async def run():
        flow = BrewWorkflow(live, send)
        await flow.observe({'type': 'session.ready'})
        await flow.tick(greeting_done=True)
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-grounds'
        run = {'workflow_id': sent[-1]['workflow_id'], 'run_id': 'after-discard'}
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'], 'result': run})
        await flow.observe({'type': 'workflow.observation', **run, 'seq': 1,
                            'source': {'frame_capture_us': [101000000]}, 'facts': {'grounds_present': 'yes'}})
        assert live.coach.phase.value == 'grounds'
        await flow.observe({'type': 'workflow.node', **run, 'seq': 2, 'node': 'grounds',
                            'status': 'completed', 'time_ms': 102000})
        assert live.coach.phase.value == 'first_pour'
        assert live.coach.observed_steps['grounds'] == 'observed'
        assert live.coach.observed_steps['rinse'] == live.coach.observed_steps['rinse_discarded'] == 'user_confirmed'
        assert rtc_omni.state(live)['confirmation_source'] == 'camera'
    replay.client.portal.call(run)


def test_spoken_pour_transitions_retire_camera_run_and_resume_after_bloom(cup):
    from coffee_helper.omni_brew_workflow import BrewWorkflow

    replay = CupReplay(cup)
    live = replay.live
    live.stage_live = True
    live.coach.recipe.pours = 2
    live.coach.recipe.bloom_seconds = 30
    replay.say('我选云南', expected_phase='acquire')
    for action, phase in [('dripper_placed','paper'), ('paper_placed','rinse'),
                          ('paper_rinsed','discard_rinse'), ('rinse_discarded','grounds'),
                          ('grounds_added','first_pour')]:
        replay.say('我做好了', action=action, expected_phase=phase)
    replay.say('水开始倒了', action='pour_started', round_number=1, expected_phase='pouring')
    sent = []

    async def send(event):
        sent.append(event)

    flow = BrewWorkflow(live, send)

    async def start():
        await flow.observe({'type': 'session.ready'})
        await flow.tick(greeting_done=True)
        assert sent[-1]['workflow_id'].endswith('-pour_1')
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'workflow_id': sent[-1]['workflow_id'], 'run_id': 'first-stop'}})
    replay.client.portal.call(start)
    replay.say('这一步做好了', 10, action='pour_ended', round_number=1, expected_phase='wait')
    async def hold():
        await flow.observe({'type': 'workflow.node', 'workflow_id': flow.definition['id'],
                            'run_id': 'first-stop', 'node': 'pour_1', 'status': 'completed', 'seq': 2,
                            'time_ms': 10000})
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.cancel'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'status': 'cancelled'}})
        assert live.coach.observed_steps['pour_1'] == 'user_confirmed'
        assert live.coach.deadline == 40
    replay.client.portal.call(hold)
    replay.say('做好了', 39, accepted=False, action='pour_started', round_number=2, expected_phase='wait')
    replay.clock(40)

    async def resume():
        await flow.tick(greeting_done=True)
        request = sent[-1]
        assert request['workflow_id'].endswith('-start_pour_2')
        assert flow.definition['flow']['nodes']['start_pour_2']['respond_immediately']
        run = {'workflow_id': request['workflow_id'], 'run_id': 'after-bloom'}
        await flow.observe({'type': 'workflow.result', 'request_id': request['request_id'], 'result': run})
        for seq, (node, phase) in enumerate([('start_pour_2','pouring'), ('pour_2','drawdown'), ('finish','done')], 1):
            await flow.observe({'type': 'workflow.node', **run, 'seq': seq, 'time_ms': (40+seq)*1000,
                                'node': node, 'status': 'completed'})
            assert live.coach.phase.value == phase
        assert live.coach.pour_count == 2
    replay.client.portal.call(resume)


def test_spoken_done_during_visual_transition_cannot_confirm_the_following_node(cup):
    from coffee_helper.omni_preparation import scope

    replay = CupReplay(cup)
    live = replay.live
    live.stage_live = True
    replay.say('我选云南', expected_phase='acquire')
    replay.say('架好了', action='dripper_placed', expected_phase='paper')
    heard = scope(live, None)
    async def run():
        await live.apply_omni_visual_state({'phase':'rinse','pours':0,'round':None,'node':'paper',
                                            'status':'completed','observed_steps':{'paper':'observed'}})
        source = {'epoch':1,'configuration_revision':1,'input_revision':3}
        await rtc_omni.committed(live, {'type':'input_audio_transcription.committed','item_id':'both-done',
                                       'source_identity':source,'record':{'current':{'text':'做好了','rejected':False}}},
                                 heard_scope=heard)
        result = await rtc_omni.confirm_from_tool(live, {'source_identity':source,'arguments':{'action':'paper_rinsed'}})
        assert result['detail'] == 'step_changed_since_input'
        assert live.coach.phase.value == 'rinse' and 'rinse' not in live.coach.observed_steps
    replay.client.portal.call(run)
