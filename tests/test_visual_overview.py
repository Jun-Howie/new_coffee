import asyncio
import json
from types import SimpleNamespace

import httpx

from coffee_helper import server, visual_mcp
from coffee_helper.domain import Coach, Observation, Recipe
from coffee_helper.vision import Frame, Vision


def test_full_frame_apparatus_check_is_light_and_reuses_the_same_evidence():
    calls = []
    async def handler(request):
        payload = json.loads(request.content)
        calls.append(payload)
        assert set(payload['questions']) == {'visible', 'carafe', 'dripper'}
        assert len(payload['images']) == 1
        return httpx.Response(200, json={'answers': {
            'visible': {'probabilities': {'clear': .99, 'occluded': .01}},
            'carafe': {'probabilities': {'present': .99, 'absent': .01}},
            'dripper': {'probabilities': {'present': .98, 'absent': .02}},
        }})
    async def run():
        reader = Vision()
        await reader.http.aclose()
        reader.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        try:
            frame = Frame(4, b'full-frame', 'overview', 'same-frame')
            first = await reader.confirm_apparatus_overview(frame)
            second = await reader.confirm_apparatus_overview(frame)
            assert first is second and first.roi is None
            assert first.objects == {'carafe': 'present', 'dripper': 'present'}
            assert len(calls) == 1
        finally:
            await reader.close()
    asyncio.run(run())


def test_ordinary_visual_uncertainty_preserves_spatial_history(monkeypatch, tmp_path):
    monkeypatch.setattr(server, 'ROOT', tmp_path)
    async def run():
        live = server.Live(SimpleNamespace(), Recipe(), 'test')
        live.coach.history.append(Observation(1, visible='clear'))
        region = live.region
        before = live.scene_health.snapshot()
        live.scene_health._set('checking', 'judgment_unavailable')
        live.visual_changed(before)
        assert live.region is region
        assert len(live.coach.history) == 1
        before = live.scene_health.snapshot()
        live.scene_health._set('checking', 'camera_moved')
        live.visual_changed(before)
        assert live.region is not region
        assert not live.coach.history
        await live.close()
    asyncio.run(run())


def test_mcp_keeps_clear_partial_facts_during_ordinary_uncertainty():
    async def run():
        coach = Coach()
        coach.clock = 2
        health = SimpleNamespace(snapshot=lambda: {
            'status': 'checking', 'reason': 'judgment_unavailable', 'revision': 2})
        live = SimpleNamespace(coach=coach, epoch=1, active=True, ws=object(),
                               resume_needs_confirmation=False, scene_health=health)
        obs = Observation(2, visible='clear', objects={'carafe': 'unknown', 'dripper': 'present'})
        result = await visual_mcp.judge_brew_step(live, observation=obs)
        assert result['status'] == 'ok'
        assert result['facts']['dripper'] == 'present'
        assert result['facts']['carafe'] == 'unknown'
        assert result['visual_health']['status'] == 'checking'
    asyncio.run(run())


def test_mcp_crop_absence_never_claims_whole_scene_object_loss():
    async def run():
        coach=Coach()
        coach.clock=2
        live=SimpleNamespace(coach=coach,epoch=1,active=True,ws=object(),
                             resume_needs_confirmation=False,frames=[])
        obs=Observation(2,visible='clear',roi=[.2,.2,.2,.2],
            objects={'carafe':'absent','dripper':'present'},assembly='off',
            carafe_visible='no',evidence='分享壶被拿走了',confidence={'carafe':.99,'dripper':.98})
        original=dict(obs.objects)
        result=await visual_mcp.judge_brew_step(live,observation=obs)
        assert result['camera_scope']=='crop'
        assert result['facts']['carafe']=='unknown'
        assert result['facts']['dripper']=='present'
        assert result['facts']['assembly']=='unknown'
        assert result['facts']['carafe_visible']=='unknown'
        assert result['step_check']=='unknown'
        assert result['evidence']==''
        assert 'carafe' not in result['confidence']
        assert result['confidence']['dripper']==.98
        assert obs.objects==original and obs.assembly=='off'
        obs.visible='absent'
        result=await visual_mcp.judge_brew_step(live,observation=obs)
        assert result['reason']=='crop_does_not_establish_absence'
        assert result['facts']['visible']=='unknown'
        assert result['facts']['dripper']=='present'
    asyncio.run(run())


def test_mcp_full_frame_can_report_confirmed_object_absence():
    async def run():
        coach=Coach();coach.clock=2
        live=SimpleNamespace(coach=coach,epoch=1,active=True,ws=object(),
                             resume_needs_confirmation=False,frames=[])
        obs=Observation(2,visible='clear',objects={'carafe':'absent','dripper':'present'})
        result=await visual_mcp.judge_brew_step(live,observation=obs)
        assert result['camera_scope']=='full_frame'
        assert result['facts']['carafe']=='absent'
        assert result['step_check']=='not_observed'
    asyncio.run(run())


def test_mcp_lost_health_also_scopes_crop_absence():
    async def run():
        coach=Coach();coach.clock=2
        health=SimpleNamespace(snapshot=lambda:{'status':'lost','reason':'camera_moved','revision':3})
        obs=Observation(2,visible='clear',roi=[.1,.1,.3,.3],objects={'dripper':'absent','paper':'present'})
        live=SimpleNamespace(coach=coach,epoch=1,active=True,ws=object(),
                             resume_needs_confirmation=False,frames=[],scene_health=health,
                             _visual_mcp_observation=obs)
        for result in (await visual_mcp.judge_brew_step(live,observation=obs),
                       await visual_mcp.judge_brew_step(live)):
            assert result['camera_scope']=='crop'
            assert result['facts']['dripper']=='unknown'
            assert result['facts']['paper']=='present'
            assert result['step_check']=='unknown'
    asyncio.run(run())
