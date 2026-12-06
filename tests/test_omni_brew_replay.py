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

    def clock(self, seconds):
        self.sequence += 1
        result = self.client.post('/api/live/' + self.identifier + '/push', json={
            'sequence': self.sequence,
            'messages': [{'kind': 'text', 'value': {'type': 'clock', 't': seconds}}],
        })
        assert result.status_code == 200, result.text

    def say(self, text, seconds=None, *, expected_phase=None, accepted=True):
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
        assert result['accepted'] is accepted, (text, result)
        if expected_phase:
            assert self.live.coach.phase.value == expected_phase, text
        snapshot = rtc_omni.state(self.live)
        assert snapshot['fresh'] is False and snapshot['observation'] is None
        assert snapshot['visual_available'] is False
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
    replay.say('滤杯放好了，你看一下。', 12.93, expected_phase='paper')
    replay.say('滤纸放好了。', 80.13, expected_phase='rinse')
    replay.say('滤纸润湿贴好了。', 144.03, expected_phase='discard_rinse')
    replay.say('润纸水倒掉了。', 167.432, expected_phase='discard_rinse')
    replay.say('滤杯放回去了。', 194.131, expected_phase='grounds')
    replay.say('咖啡粉加好了。', 207.33, expected_phase='first_pour')
    assert replay.live.coach.pour_count == 0 and replay.live.coach.deadline is None

    replay.say('第一轮注水完成了。', 261.995, expected_phase='wait')
    deadline = replay.live.coach.deadline
    assert deadline == pytest.approx(281.995)
    replay.say('第二轮注水完成了。', 270, expected_phase='wait', accepted=False)
    assert replay.live.coach.deadline == deadline and replay.live.coach.pour_count == 1
    replay.clock(deadline)
    assert replay.live.coach.phase.value == 'next_pour'
    replay.say('第二轮注水完成了。', 309.33, expected_phase='intermediate_wait')
    replay.say('第三轮注水完成了。', 310, expected_phase='intermediate_wait', accepted=False)
    replay.say('水位降下来了。', 311.129, expected_phase='next_pour')
    replay.say('第三轮注水完成了。', 333.845, expected_phase='drawdown')
    replay.clock(394.0)
    assert replay.live.coach.phase.value == 'drawdown'
    assert replay.live.coach.observed_steps.get('finish') is None
    event = replay.say('最后一滴滴完了。', 394.966, expected_phase='done')
    turns = len(replay.live.coach.spoken_turns)
    replay.client.portal.call(rtc_omni.committed, replay.live, event)
    assert len(replay.live.coach.spoken_turns) == turns
    assert replay.live.coach.pour_count == 3
    assert replay.live.coach.observed_steps['finish'] == 'user_confirmed'
    assert not replay.live.coach.history and replay.live.stats['inferences'] == 0
