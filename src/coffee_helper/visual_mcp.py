"""Read-only visual judgement exposed through an in-process MCP connection."""
from __future__ import annotations

import asyncio
import json
import time

from mcp import Client
from mcp.server import MCPServer
from mcp.types import ToolAnnotations

from .vision import Vision

TOOL_NAME = 'judge_brew_step'
REFRESH_TIMEOUT = 3.5
MAX_FRAME_AGE = 3.
MAX_OBSERVATION_AGE = 5.


def _signature(live):
    coach = live.coach
    return (live.epoch, coach.phase.value, coach.phase_since)


def _available(live):
    return (live.active and live.ws is not None
            and not live.resume_needs_confirmation
            and not live.coach.resume_pending
            and (hasattr(live,'scene_health') or not live.coach.transport_stale))


def _unknown(live, reason):
    return {
        'tool': TOOL_NAME, 'protocol': 'mcp', 'phase': live.coach.phase.value,
        'status': 'unknown', 'reason': reason, 'frame_time': None,
        'facts': {}, 'confidence': {}, 'evidence': '',
        'step_check': 'unknown',
    }


def _step_check(phase, facts):
    """Describe visible support for this step without authorizing progression."""
    requirements = {
        'acquire': (('carafe', 'present'), ('dripper', 'present')),
        'dripper': (('carafe', 'present'), ('dripper', 'present')),
        'paper': (('paper', 'present'),),
        'rinse': (('paper_wet', 'yes'),),
        'grounds': (('grounds', 'present'),),
        'first_pour': (('flow', 'yes'),),
        'pouring': (('flow', 'yes'),),
        'wait': (('flow', 'no'),),
        'intermediate_wait': (('flow', 'no'), ('surface', 'low')),
        'next_pour': (('surface', 'low'),),
    }.get(phase)
    if requirements is None:
        return 'unknown'
    actual = [facts.get(field, 'unknown') for field, _ in requirements]
    if any(value == 'unknown' for value in actual):
        return 'unknown'
    return ('supported' if all(facts[field] == expected for field, expected in requirements)
            else 'not_observed')


def _scoped_facts(observation):
    fields = ('bed', 'flow', 'finish', 'paper_shape', 'paper_wet', 'adding_powder',
              'paper_wetness', 'paper_fit', 'rinse_disposal', 'carafe_liquid',
              'carafe_visible', 'assembly', 'surface', 'scene_issue')
    facts = {name: getattr(observation, name, 'unknown') for name in fields}
    facts.update({name: observation.objects.get(name, 'unknown')
                  for name in ('carafe', 'dripper', 'paper', 'grounds')})
    facts['visible'] = observation.visible
    if observation.roi is not None:
        for name in ('carafe', 'dripper'):
            if facts[name] == 'absent':
                facts[name] = 'unknown'
        if facts['visible'] == 'absent':
            facts['visible'] = 'unknown'
        if facts['carafe_visible'] == 'no':
            facts['carafe_visible'] = 'unknown'
        if facts['assembly'] == 'off':
            facts['assembly'] = 'unknown'
    return facts


def _attach_scope(result, observation):
    result['camera_scope'] = 'crop' if observation.roi is not None else 'full_frame'
    if observation.roi is not None:
        result['roi'] = observation.roi
        result['scope_note'] = '局部画面外的器具是否存在，无法由这张裁剪图确认。'
        # Free-form summaries can repeat a crop-only absence as a global claim.
        result['evidence'] = ''
        result['confidence'] = {name: value for name, value in result.get('confidence', {}).items()
                                if result['facts'].get(name) != 'unknown'}
    return result


def _result(live, observation, source):
    if observation.visible != 'clear':
        result = _unknown(live, 'view_' + observation.visible)
        if observation.roi is not None and observation.visible == 'absent':
            result['reason'] = 'crop_does_not_establish_absence'
            result['frame_time'] = observation.t
            result['facts'] = _scoped_facts(observation)
        return _attach_scope(result, observation)
    facts = _scoped_facts(observation)
    result = {
        'tool': TOOL_NAME, 'protocol': 'mcp', 'phase': live.coach.phase.value,
        'status': 'ok', 'reason': source, 'frame_time': observation.t,
        'facts': facts,
        'confidence': {name: float(value) for name, value in observation.confidence.items()
                       if isinstance(value, (float, int)) and 0 <= value <= 1},
        'evidence': observation.evidence[:800],
        'step_check': _step_check(live.coach.phase.value, facts),
    }
    health=getattr(live,'scene_health',None)
    if health:
        result['visual_health']=health.snapshot()
    return _attach_scope(result, observation)


def _health_blocks_evidence(health):
    return health and health['status']!='ok' and not (
        health['status']=='checking' and health['reason'] in (None,'judgment_unavailable'))


async def _observe(live, refresh):
    if not _available(live):
        return _unknown(live, 'session_unavailable')
    signature = _signature(live)
    coach = live.coach
    health=getattr(live,'scene_health',None)
    if _health_blocks_evidence(health.snapshot() if health else None):
        result=_unknown(live,health.snapshot()['reason'] or 'view_checking')
        result['visual_health']=health.snapshot()
        observation=getattr(live,'_visual_mcp_observation',None)
        if (observation is not None and observation.t>=coach.phase_since
                and getattr(live,'_visual_mcp_observation_signature',_signature(live))==_signature(live)
                and 0 <= coach.clock-observation.t <= MAX_OBSERVATION_AGE):
            result['frame_time']=observation.t
            result['facts']=_scoped_facts(observation)
            result['confidence']=dict(observation.confidence)
            return _attach_scope(result,observation)
        return result
    obscured = None
    if not refresh:
        cached = getattr(live, '_visual_mcp_cache', None)
        if (cached and cached[0] == signature
                and cached[1].t >= coach.phase_since
                and time.monotonic() - cached[2] <= MAX_OBSERVATION_AGE
                and 0 <= coach.clock - cached[1].t <= MAX_OBSERVATION_AGE
                and cached[1].visible == 'clear'):
            return _result(live, cached[1], 'recent_tool_observation')
        if coach.history:
            observation = coach.history[-1]
            if (observation.t >= coach.phase_since
                    and 0 <= coach.clock - observation.t <= MAX_OBSERVATION_AGE):
                if observation.visible == 'clear':
                    return _result(live, observation, 'recent_workflow_observation')
                obscured = _result(live, observation, 'recent_workflow_observation')

    frames = [frame for frame in list(live.frames)[-4:]
              if frame.t >= coach.phase_since and 0 <= coach.clock - frame.t <= MAX_FRAME_AGE]
    if not frames:
        return obscured or _unknown(live, 'no_current_frame')
    # A separate reader keeps refresh cancellation from changing the background
    # detector's task set or sharing mutable model caches with it.
    reader = Vision()
    try:
        observation, _ = await asyncio.wait_for(
            reader.decide(frames, phase=coach.phase.value), timeout=REFRESH_TIMEOUT)
    except asyncio.TimeoutError:
        return _unknown(live, 'visual_timeout')
    except Exception:
        return _unknown(live, 'visual_unavailable')
    finally:
        await reader.close()
    if not _available(live) or signature != _signature(live):
        return _unknown(live, 'workflow_changed')
    if not 0 <= live.coach.clock - observation.t <= MAX_OBSERVATION_AGE:
        return _unknown(live, 'observation_expired')
    live._visual_mcp_cache = (signature, observation, time.monotonic())
    return _result(live, observation, 'fresh_visual_observation')


def visual_server(live, observation=None):
    """Bind one MCP server to one live session; no network listener is created."""
    server = MCPServer('coffee-vision', log_level='ERROR')
    requested_signature=_signature(live)

    @server.tool(name=TOOL_NAME, description=(
        'Inspect the current coffee brewing step using recent camera evidence. '
        'Returns visible facts, confidence and a read-only step check. '
        'Unknown never implies that an action is complete.'
    ), annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False))
    async def visual_tool(refresh: bool = False) -> dict:
        lock = getattr(live, '_visual_mcp_lock', None)
        if lock is None:
            lock = live._visual_mcp_lock = asyncio.Lock()
        async with lock:
            if observation is not None:
                health=getattr(live,'scene_health',None)
                if (not _available(live) or requested_signature!=_signature(live)
                        or observation.t<live.coach.phase_since
                        or not 0 <= live.coach.clock-observation.t <= MAX_OBSERVATION_AGE
                        or (observation is getattr(live,'_visual_mcp_observation',None)
                            and getattr(live,'_visual_mcp_observation_signature',requested_signature)!=requested_signature)):
                    result=_unknown(live,'observation_expired')
                    if health:result['visual_health']=health.snapshot()
                    return result
                if _health_blocks_evidence(health.snapshot() if health else None):
                    result=_unknown(live,health.snapshot()['reason'] or 'view_checking')
                    result['visual_health']=health.snapshot()
                    result['frame_time']=observation.t
                    result['facts']=_scoped_facts(observation)
                    return _attach_scope(result,observation)
                if 0 <= live.coach.clock-observation.t <= MAX_OBSERVATION_AGE:
                    return _result(live,observation,'triggering_workflow_observation')
                return _unknown(live,'observation_expired')
            return await _observe(live, refresh)

    return server


async def judge_brew_step(live, *, refresh=False, observation=None):
    """Discover and call the visual tool through the standard MCP protocol."""
    async with Client(visual_server(live,observation), mode='legacy', read_timeout_seconds=4.5) as client:
        tools = await client.list_tools()
        if TOOL_NAME not in {tool.name for tool in tools.tools}:
            raise RuntimeError('Visual MCP tool is unavailable')
        reply = await client.call_tool(TOOL_NAME, {'refresh': refresh})
        if reply.is_error:
            result = _unknown(live, 'mcp_tool_error')
        else:
            result = reply.structured_content
            if result is None:
                result = json.loads(next(item.text for item in reply.content if item.type == 'text'))
    log = getattr(live, 'log', None)
    if log:
        log('visual-tools.jsonl', result)
    return result

