"""Recovery retains the original server-owned brew and deadline."""
import asyncio
from types import SimpleNamespace

from test_core import app_env


def test_recovered_poll_keeps_bean_and_original_bloom(app_env):
    client,login,server,_=app_env
    login()
    result=client.post('/api/live/start',json={'bean_id':'ethiopia_74110','pours':2})
    assert result.status_code==200
    identifier=result.json()['session']
    live=server.http_lives[identifier].live
    live.coach.manual('first_done',10)
    original_deadline=live.coach.deadline
    original_bean=dict(live.selected_bean)
    live.coach.tick(original_deadline+2)
    # Polling the retained ID returns the same object even after a bloom expires.
    request=SimpleNamespace(state=SimpleNamespace(user={'username':live.username}))
    assert server.owned_http(request,identifier).live is live
    assert live.selected_bean==original_bean
    assert live.coach.deadline==original_deadline
    assert live.coach.phase.value=='next_pour'
    assert client.delete('/api/live/'+identifier).status_code==200


def test_only_rtc_has_extended_recovery_lease(app_env,monkeypatch):
    _,_,server,_=app_env
    closed=[]
    async def tick(_): pass
    monkeypatch.setattr(server.asyncio,'sleep',tick)
    monkeypatch.setattr(server.time,'monotonic',lambda:100)
    for mode,age in [('rtc',119),('rtc',121),('legacy',46)]:
        calls=[]
        bridge=SimpleNamespace(closed=False,last_seen=100-age,live=SimpleNamespace(voice_transport=mode))
        async def close(reason):
            calls.append(reason);bridge.closed=True
        bridge.close=close
        # Terminate a retained lease without sleeping or changing its state.
        if age==119:
            async def retained_tick(_):
                if bridge.last_seen==100-age:
                    bridge.last_seen=100
                else:
                    bridge.closed=True
            monkeypatch.setattr(server.asyncio,'sleep',retained_tick)
        else:
            monkeypatch.setattr(server.asyncio,'sleep',tick)
        asyncio.run(server.HttpBridge.expire(bridge))
        closed.append(calls)
    assert closed==[[],['http_lease_expired'],['http_lease_expired']]
