"""Isolated live-provider acceptance app. Uses only synthetic accounts and observations."""
import uvicorn
from fastapi import Request

from coffee_helper import server
from coffee_helper.config import ROOT
from coffee_helper.domain import Observation

server.auth.add_user('rtc-isolated-probe','synthetic-voice-test-password')

@server.app.post('/api/live/{identifier}/fixture-observation')
def fixture_observation(identifier: str, request: Request):
    live = server.owned_rtc(request,identifier)
    sample = Observation(t=live.coach.clock, visible='clear', apparatus='bare_dripper',
                         objects={'carafe':'present','dripper':'present','paper':'absent','grounds':'absent'})
    live.coach.observe(sample)
    live.rtc_observation.record(live,sample)
    return {'ok':True}

uvicorn.run(server.app,host='127.0.0.1',port=8768,access_log=False)
