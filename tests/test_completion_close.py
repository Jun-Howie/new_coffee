"""Closing a completed brew keeps its final client timing."""
import asyncio
import json
import secrets

import pytest
from fastapi.testclient import TestClient

from coffee_helper import server
from coffee_helper.auth import AuthStore
from coffee_helper.beans import BEANS
from coffee_helper.domain import Phase


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(server, 'ROOT', tmp_path)
    monkeypatch.setattr(server, 'auth', AuthStore(tmp_path))
    password=secrets.token_urlsafe(24)
    server.auth.add_user('timing-test',password)
    with TestClient(server.app,base_url='https://testserver',headers={'Origin':'https://testserver'}) as client:
        response=client.post('/api/auth/login',json={'username':'timing-test','password':password})
        client.headers['X-CSRF-Token']=response.json()['csrf']
        yield client


def start(client):
    response=client.post('/api/live/start',json={'bean_id':BEANS[0]['id']})
    session=response.json()['session']
    return session, server.http_lives[session].live


def test_delete_records_final_timing_once_after_push(client):
    session,live=start(client)
    live.coach.phase=Phase.DONE
    timing={'bean_id':BEANS[0]['id'],'seconds':203.3,'source':'camera'}
    live.record_brew_timing(timing)
    response=client.request('DELETE','/api/live/'+session,json={'brew_timing':timing})
    assert response.status_code==200
    rows=(live.logdir/'timing.jsonl').read_text().splitlines()
    assert len(rows)==1 and json.loads(rows[0])['seconds']==203.3
    assert session not in server.http_lives


def test_delete_saves_when_timing_push_was_aborted(client):
    session,live=start(client)
    live.coach.phase=Phase.DONE
    timing={'bean_id':BEANS[0]['id'],'seconds':244.5,'source':'camera'}
    assert client.request('DELETE','/api/live/'+session,json={'brew_timing':timing}).status_code==200
    assert json.loads((live.logdir/'timing.jsonl').read_text())['seconds']==244.5


def test_delete_does_not_manufacture_completion(client):
    session,live=start(client)
    timing={'bean_id':BEANS[0]['id'],'seconds':244.5,'source':'camera'}
    assert client.request('DELETE','/api/live/'+session,json={'brew_timing':timing}).status_code==200
    assert not (live.logdir/'timing.jsonl').exists()


def test_stop_event_records_before_closing(client):
    session,live=start(client)
    live.coach.phase=Phase.DONE
    timing={'bean_id':BEANS[0]['id'],'seconds':199.1,'source':'replay'}
    asyncio.run(live.receive({'text':json.dumps({'type':'stop','brew_timing':timing})}))
    assert not live.active
    assert json.loads((live.logdir/'timing.jsonl').read_text())['seconds']==199.1
    assert client.delete('/api/live/'+session).status_code==200


@pytest.mark.parametrize('body,status', [(b'[]',400),(b'{"brew_timing":[]}',400),(b'x'*1025,413)])
def test_invalid_close_body_keeps_live_session(client,body,status):
    session,live=start(client)
    response=client.request('DELETE','/api/live/'+session,content=body)
    assert response.status_code==status
    assert session in server.http_lives
    assert client.delete('/api/live/'+session).status_code==200
