"""Only bounded numeric retry hints from a gateway rate limit are exposed."""
import asyncio
import httpx
import pytest
from fastapi import HTTPException
from coffee_helper import rtc_voice
from test_rtc_voice import rtc_env

@pytest.mark.parametrize('header,expected', [('12','12'),('0.5','0.5'),('garbage',None),('9999999',None)])
def test_gateway_rate_limit_keeps_status_and_safe_header(rtc_env,header,expected):
    rtc_env.provider(lambda request: httpx.Response(429,headers={'Retry-After':header},json={'error':{'message':'private'}}))
    checks=[]
    with pytest.raises(HTTPException) as error:
        asyncio.run(rtc_voice.issue_token(lambda:checks.append(True)))
    assert error.value.status_code==429
    assert error.value.headers==({'Retry-After':expected} if expected else None)
    assert 'private' not in error.value.detail
    assert len(checks)==2

def test_rate_limit_still_rechecks_session_owner(rtc_env):
    rtc_env.provider(lambda request:httpx.Response(429,headers={'Retry-After':'3'}))
    calls=[]
    def check():
        calls.append(True)
        if len(calls)>1:raise HTTPException(401,'session ended')
    with pytest.raises(HTTPException) as error:
        asyncio.run(rtc_voice.issue_token(check))
    assert error.value.status_code==401
