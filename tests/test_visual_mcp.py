"""Visual MCP session boundaries, freshness and protocol regressions."""
import asyncio
from collections import deque
from types import SimpleNamespace

from mcp import Client

from coffee_helper.domain import Coach, Observation, Phase
from coffee_helper.vision import Frame
from coffee_helper import visual_mcp


def session():
    coach = Coach()
    coach.phase = Phase.PAPER
    coach.phase_since = 3.
    coach.clock = 10.
    return SimpleNamespace(coach=coach, epoch=1, active=True, ws=object(),
                           resume_needs_confirmation=False, frames=deque())


def observation(t=9., **changes):
    return Observation(t, visible='clear',
                       objects={'carafe': 'present', 'dripper': 'present', 'paper': 'present'},
                       confidence={'paper': .97}, **changes)


def test_real_mcp_initialize_discover_and_call():
    async def run():
        live = session()
        live.coach.history.append(observation())
        before = repr(vars(live.coach))
        async with Client(visual_mcp.visual_server(live), mode='legacy') as client:
            tools = await client.list_tools()
            assert [tool.name for tool in tools.tools] == ['judge_brew_step']
            reply = await client.call_tool('judge_brew_step', {'refresh': False})
            assert not reply.is_error
            import json
            result = json.loads(reply.content[0].text)
            assert result['phase'] == 'paper'
            assert result['status'] == 'ok'
            assert result['step_check'] == 'supported'
            assert result['protocol'] == 'mcp'
        assert repr(vars(live.coach)) == before
    asyncio.run(run())


def test_cached_observation_is_read_only_and_logged():
    async def run():
        live = session()
        live.coach.history.append(observation())
        logs = []
        live.log = lambda filename, value: logs.append((filename, value))
        result = await visual_mcp.judge_brew_step(live)
        assert result['facts']['paper'] == 'present'
        assert logs[0][0] == 'visual-tools.jsonl'
        assert result['reason'] == 'recent_workflow_observation'
    asyncio.run(run())


def test_old_phase_or_expired_observation_is_unknown():
    async def run():
        for stamp in (2., 4.):
            live = session()
            live.coach.history.append(observation(stamp))
            result = await visual_mcp.judge_brew_step(live)
            assert result['status'] == 'unknown'
            assert result['reason'] == 'no_current_frame'
            assert result['facts'] == {}
    asyncio.run(run())


def test_occluded_observation_does_not_assert_completion():
    async def run():
        live = session()
        live.coach.history.append(Observation(9., visible='occluded'))
        result = await visual_mcp.judge_brew_step(live)
        assert result['status'] == 'unknown'
        assert result['reason'] == 'view_occluded'
        assert result['step_check'] == 'unknown'
    asyncio.run(run())


def test_refresh_during_voice_uses_independent_reader_without_advancing(monkeypatch):
    readers = []
    class Reader:
        def __init__(self):
            readers.append(self)
            self.closed = False
        async def decide(self, frames, *, phase):
            assert phase == 'paper'
            assert frames[-1].t == 10
            return observation(10), False
        async def close(self):
            self.closed = True
    monkeypatch.setattr(visual_mcp, 'Vision', Reader)

    async def run():
        live = session()
        live.voice_active = True
        live.frames.append(Frame(10, b'fake-jpeg'))
        before = repr(vars(live.coach))
        result = await visual_mcp.judge_brew_step(live)
        assert result['status'] == 'ok'
        assert result['reason'] == 'fresh_visual_observation'
        assert readers[0].closed
        assert repr(vars(live.coach)) == before
        repeated = await visual_mcp.judge_brew_step(live)
        assert repeated['reason'] == 'recent_tool_observation'
        assert len(readers) == 1
    asyncio.run(run())


def test_phase_change_while_refreshing_discards_result(monkeypatch):
    live = session()
    live.frames.append(Frame(10, b'fake-jpeg'))
    class Reader:
        async def decide(self, frames, *, phase):
            live.coach.phase = Phase.GROUNDS
            live.coach.phase_since = 10
            return observation(10), False
        async def close(self):
            pass
    monkeypatch.setattr(visual_mcp, 'Vision', Reader)
    result = asyncio.run(visual_mcp.judge_brew_step(live))
    assert result['status'] == 'unknown'
    assert result['reason'] == 'workflow_changed'
    assert result['phase'] == 'grounds'


def test_refresh_timeout_closes_reader(monkeypatch):
    readers = []
    class Reader:
        def __init__(self):
            self.closed = False
            readers.append(self)
        async def decide(self, frames, *, phase):
            await asyncio.sleep(1)
        async def close(self):
            self.closed = True
    monkeypatch.setattr(visual_mcp, 'Vision', Reader)
    monkeypatch.setattr(visual_mcp, 'REFRESH_TIMEOUT', .01)
    live = session()
    live.frames.append(Frame(10, b'fake-jpeg'))
    result = asyncio.run(visual_mcp.judge_brew_step(live))
    assert result['reason'] == 'visual_timeout'
    assert readers[0].closed


def test_resume_gap_cannot_use_stale_camera_evidence():
    live = session()
    live.resume_needs_confirmation = True
    live.coach.history.append(observation())
    result = asyncio.run(visual_mcp.judge_brew_step(live))
    assert result['reason'] == 'session_unavailable'
    assert result['facts'] == {}

